//////////////////////////////////////////////////////////////////////////////////////
//
//  Copyright (c) 2014-present, Egret Technology.
//  All rights reserved.
//  Redistribution and use in source and binary forms, with or without
//  modification, are permitted provided that the following conditions are met:
//
//     * Redistributions of source code must retain the above copyright
//       notice, this list of conditions and the following disclaimer.
//     * Redistributions in binary form must reproduce the above copyright
//       notice, this list of conditions and the following disclaimer in the
//       documentation and/or other materials provided with the distribution.
//     * Neither the name of the Egret nor the
//       names of its contributors may be used to endorse or promote products
//       derived from this software without specific prior written permission.
//
//  THIS SOFTWARE IS PROVIDED BY EGRET AND CONTRIBUTORS "AS IS" AND ANY EXPRESS
//  OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
//  OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
//  IN NO EVENT SHALL EGRET AND CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT,
//  INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
//  LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;LOSS OF USE, DATA,
//  OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
//  LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
//  NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE,
//  EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
//
//////////////////////////////////////////////////////////////////////////////////////

namespace egret.web {

    /**
     * @private
     * WebGPU上下文对象，提供简单的绘图接口
     * 对标WebGLRenderContext —— 共用单例，管理绘制命令、纹理、管线、顶点缓冲
     */
    export class WebGPURenderContext {

        // ===== 单例 =====
        private static instance: WebGPURenderContext;
        public static getInstance(width?: number, height?: number): WebGPURenderContext {
            if (this.instance) {
                return this.instance;
            }
            this.instance = new WebGPURenderContext(width, height);
            return this.instance;
        }

        // ===== GPU 核心对象 =====
        public device: GPUDevice = null;
        public canvasContext: GPUCanvasContext = null;
        public preferredFormat: GPUTextureFormat = 'bgra8unorm';
        public surface: HTMLCanvasElement;
        public contextLost: boolean = false;

        // ===== 绘制管理 =====
        public drawCmdManager: WebGPUDrawCmdManager;
        private vao: WebGPUVertexArrayObject;

        // ===== 缓冲区栈 =====
        public $bufferStack: WebGPURenderBuffer[];
        private currentBuffer: WebGPURenderBuffer;
        public activatedBuffer: WebGPURenderBuffer;

        // ===== 投影 =====
        public projectionX: number = NaN;
        public projectionY: number = NaN;
        public $maxTextureSize: number = 4096;

        // ===== GPU缓冲 =====
        private vertexGPUBuffer: GPUBuffer = null;
        private indexGPUBuffer: GPUBuffer = null;
        private uniformBuffer: GPUBuffer = null;
        private static readonly PROJECTION_UNIFORM_STRIDE = 256;
        private static readonly PROJECTION_UNIFORM_MAX_SLOTS = 64;
        private _projectionScratch: Float32Array = new Float32Array(2);
        private _dynamicOffsetScratch: number[] = [0];

        // ===== 滤镜专用uniform缓冲（按256字节对齐分槽，避免同帧多滤镜互相覆写） =====
        private filterUniformBuffer: GPUBuffer = null;
        private static readonly FILTER_UNIFORM_STRIDE = 256;
        private static readonly FILTER_UNIFORM_MAX_SLOTS = 64;
        private filterUniformSlot: number = 0;
        private tempBuffersToDestroy: GPUBuffer[] = [];
        private pendingReleaseBuffers: WebGPURenderBuffer[] = [];

        // ===== 管线与着色器 =====
        private pipelineCache: { [key: string]: GPURenderPipeline } = {};
        private shaderModuleCache: { [key: string]: GPUShaderModule } = {};
        private samplerCache: { [key: string]: GPUSampler } = {};
        private bindGroupLayoutCache: { [key: string]: GPUBindGroupLayout } = {};
        private pipelineLayoutCache: { [key: string]: GPUPipelineLayout } = {};

        // ===== 纹理管理 =====
        private textureViewCache: Map<GPUTexture, GPUTextureView> = new Map();
        public _defaultEmptyTexture: GPUTexture = null;
        private _defaultEmptyTextureView: GPUTextureView = null;

        // ===== BindGroup跨帧缓存（配合Dynamic Uniform Offset避免每DrawCall重建）=====
        private _primitiveBindGroup: GPUBindGroup = null;
        private _textureBindGroupLinear: Map<GPUTexture, GPUBindGroup> = new Map();
        private _textureBindGroupNearest: Map<GPUTexture, GPUBindGroup> = new Map();
        private _batchBindGroupCache: Map<string, GPUBindGroup> = new Map();
        private _nextGpuTexId: number = 1;
        private static readonly BATCH_BINDGROUP_CACHE_MAX: number = 256;

        // ===== 混合模式映射 =====
        public static blendModesForGPU: { [key: string]: GPUBlendState } = null;

        // ===== 当前滤镜 =====
        public $filter: ColorMatrixFilter = null;

        // ===== 当前混合模式 =====
        private currentBlendMode: string = "source-over";

        // ===== 初始化状态 =====
        public _initialized: boolean = false;
        private _initPromise: Promise<void> = null;
        public deviceEpoch: number = 0;

        public constructor(width?: number, height?: number) {
            this.surface = egret.sys.mainCanvas(width, height);
            this.$bufferStack = [];
            this.drawCmdManager = new WebGPUDrawCmdManager();
            this.vao = new WebGPUVertexArrayObject();

            this.setGlobalCompositeOperation("source-over");

            // WebGPU模式下同步初始化压缩纹理能力，避免Capabilities.supportedCompressedTexture误触发WebGLRenderContext初始化
            egret.Capabilities._supportedCompressedTexture = {
                pvrtc: false,
                astc: false,
                etc1: false,
                etc2: false,
                s3tc: false,
                bptc: false
            };

            // 启动异步初始化
            this._initPromise = this.initWebGPU();
        }

        // ===================== 初始化 =====================

        private async initWebGPU(): Promise<void> {
            try {
                if (!navigator.gpu) {
                    throw new Error('WebGPU not supported');
                }

                const adapter = await navigator.gpu.requestAdapter({
                    powerPreference: 'high-performance'
                });
                if (!adapter) {
                    throw new Error('No appropriate WebGPU adapter found');
                }

                const requiredFeatures: string[] = [];
                if (adapter.features) {
                    if (adapter.features.has('texture-compression-astc')) {
                        requiredFeatures.push('texture-compression-astc');
                    }
                    if (adapter.features.has('texture-compression-etc2')) {
                        requiredFeatures.push('texture-compression-etc2');
                    }
                    if (adapter.features.has('texture-compression-bc')) {
                        requiredFeatures.push('texture-compression-bc');
                    }
                }
                this.device = await adapter.requestDevice(requiredFeatures.length > 0 ? { requiredFeatures: requiredFeatures as any } : undefined);
                if (!this.device) {
                    throw new Error('Failed to create WebGPU device');
                }

                // 按设备实际支持的压缩纹理特性同步Capabilities（移动端ASTC/ETC2、桌面端BC/S3TC/BPTC，不支持PVRTC）
                const hasETC2 = !!(this.device.features && this.device.features.has('texture-compression-etc2'));
                const hasBC = !!(this.device.features && this.device.features.has('texture-compression-bc'));
                egret.Capabilities._supportedCompressedTexture = {
                    pvrtc: false,
                    astc: !!(this.device.features && this.device.features.has('texture-compression-astc')),
                    etc1: hasETC2,
                    etc2: hasETC2,
                    s3tc: hasBC,
                    bptc: hasBC
                };

                // 设备代数递增并清理上一代device绑定的缓存
                this.deviceEpoch++;
                this.textureViewCache.clear();
                this._textureBindGroupLinear.clear();
                this._textureBindGroupNearest.clear();
                this._batchBindGroupCache.clear();
                this._primitiveBindGroup = null;
                this.pipelineCache = {};
                this.shaderModuleCache = {};
                this.samplerCache = {};
                this.bindGroupLayoutCache = {};
                this.pipelineLayoutCache = {};
                this.texturesToDestroy.length = 0;
                this.tempBuffersToDestroy.length = 0;

                // 设备丢失处理
                this.device.lost.then((info) => {
                    console.error('WebGPU device lost:', info.message, 'reason:', info.reason);
                    this.contextLost = true;
                    this._initialized = false;
                    // 如果不是主动销毁，尝试恢复
                    if (info.reason !== 'destroyed') {
                        console.log('Attempting WebGPU device recovery...');
                        this._initPromise = this.initWebGPU();
                    }
                });

                // 获取canvas上下文
                this.canvasContext = this.surface.getContext('webgpu') as GPUCanvasContext;
                this.preferredFormat = navigator.gpu.getPreferredCanvasFormat();
                this.canvasContext.configure({
                    device: this.device,
                    format: this.preferredFormat,
                    alphaMode: 'premultiplied',
                });

                this.$maxTextureSize = this.device.limits.maxTextureDimension2D || 4096;

                // 创建GPU缓冲
                this.createGPUBuffers();
                // 创建着色器模块
                this.createShaderModules();
                // 创建采样器
                this.createSamplers();
                // 创建管线布局
                this.createBindGroupLayouts();
                // 创建默认管线（含stencil变体）
                this.createDefaultPipelines();
                // 创建滤镜管线
                this.createFilterPipelines();
                // 创建默认空纹理
                this.createDefaultEmptyTexture();

                this.contextLost = false;
                this._initialized = true;
                
            } catch (e) {
                console.error('WebGPU initialization failed:', e);
                this.contextLost = true;
            }
        }

        /**
         * 确保初始化完成
         */
        public async ensureInitialized(): Promise<boolean> {
            if (this._initialized) return true;
            if (this._initPromise) {
                await this._initPromise;
            }
            return this._initialized;
        }

        // ===================== GPU 缓冲创建 =====================

        private createGPUBuffers(): void {
            const maxVertBytes = 2048 * 4 * 6 * 4; // maxQuads * 4verts * 6floats * 4bytes
            this.vertexGPUBuffer = this.device.createBuffer({
                size: maxVertBytes,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });

            const maxIndexBytes = 2048 * 6 * 2; // maxQuads * 6indices * 2bytes(uint16)
            this.indexGPUBuffer = this.device.createBuffer({
                size: maxIndexBytes,
                usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
            });

            // 投影uniform buffer（256字节动态偏移 * 64槽 = 16KB，支持单次submit跨多RenderTarget切换投影）
            this.uniformBuffer = this.device.createBuffer({
                size: WebGPURenderContext.PROJECTION_UNIFORM_STRIDE * WebGPURenderContext.PROJECTION_UNIFORM_MAX_SLOTS,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });

            // 滤镜专用分槽uniform buffer（256字节 * 64槽 = 16KB）
            this.filterUniformBuffer = this.device.createBuffer({
                size: WebGPURenderContext.FILTER_UNIFORM_STRIDE * WebGPURenderContext.FILTER_UNIFORM_MAX_SLOTS,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
        }

        // ===================== 着色器 =====================

        private createShaderModules(): void {
            this.shaderModuleCache['default_vert'] = this.device.createShaderModule({
            code: WGShaderLib.default_vert
            });
            this.shaderModuleCache['texture_frag'] = this.device.createShaderModule({
            code: WGShaderLib.texture_frag
            });
            this.shaderModuleCache['batch_vert'] = this.device.createShaderModule({
            code: WGShaderLib.batch_vert
            });
            this.shaderModuleCache['texture_batch_frag'] = this.device.createShaderModule({
            code: WGShaderLib.texture_batch_frag
            });
            this.shaderModuleCache['primitive_frag'] = this.device.createShaderModule({
            code: WGShaderLib.primitive_frag
            });
            this.shaderModuleCache['colorTransform_frag'] = this.device.createShaderModule({
            code: WGShaderLib.colorTransform_frag
            });
            this.shaderModuleCache['blur_frag'] = this.device.createShaderModule({
            code: WGShaderLib.blur_frag
            });
            this.shaderModuleCache['glow_frag'] = this.device.createShaderModule({
            code: WGShaderLib.glow_frag
            });
            this.shaderModuleCache['texture_etc_alphamask_frag'] = this.device.createShaderModule({
            code: WGShaderLib.texture_etc_alphamask_frag
            });
            this.shaderModuleCache['colorTransform_etc_alphamask_frag'] = this.device.createShaderModule({
            code: WGShaderLib.colorTransform_frag_etc_alphamask_frag
            });
        }

        // ===================== 采样器 =====================

        private createSamplers(): void {
            this.samplerCache['linear'] = this.device.createSampler({
                magFilter: 'linear',
                minFilter: 'linear',
                addressModeU: 'clamp-to-edge',
                addressModeV: 'clamp-to-edge',
            });
            this.samplerCache['nearest'] = this.device.createSampler({
                magFilter: 'nearest',
                minFilter: 'nearest',
                addressModeU: 'clamp-to-edge',
                addressModeV: 'clamp-to-edge',
            });
        }

        // ===================== BindGroup布局 =====================

        private createBindGroupLayouts(): void {
            // group(0) texture管线布局：动态偏移uniform + sampler + texture
            this.bindGroupLayoutCache['texture'] = this.device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' as const, hasDynamicOffset: true } },
                    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' as const } },
                    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                ]
            });
            // group(0) primitive管线布局：动态偏移uniform
            this.bindGroupLayoutCache['primitive'] = this.device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' as const, hasDynamicOffset: true } },
                ]
            });
            // group(1) filter uniform布局：单一uniform buffer（用于colorTransform/blur/glow）
            this.bindGroupLayoutCache['filter'] = this.device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' as const } },
                ]
            });
            // group(0) ETC alpha mask纹理布局：动态偏移uniform + sampler + texture + alphaMaskSampler + alphaMaskTexture
            this.bindGroupLayoutCache['texture_etc_alpha'] = this.device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' as const, hasDynamicOffset: true } },
                    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' as const } },
                    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' as const } },
                    { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                ]
            });

            // group(0) 8纹理合批管线布局：动态偏移uniform + 1 sampler + 8 textures
            this.bindGroupLayoutCache['texture_batch'] = this.device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' as const, hasDynamicOffset: true } },
                    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' as const } },
                    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                    { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } },
                ]
            });

            this.pipelineLayoutCache['texture'] = this.device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayoutCache['texture']]
            });
            this.pipelineLayoutCache['texture_batch'] = this.device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayoutCache['texture_batch']]
            });
            this.pipelineLayoutCache['primitive'] = this.device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayoutCache['primitive']]
            });
            // filter管线布局 = group(0)=texture + group(1)=filter
            this.pipelineLayoutCache['filter'] = this.device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayoutCache['texture'], this.bindGroupLayoutCache['filter']]
            });
            // ETC alpha mask管线布局
            this.pipelineLayoutCache['texture_etc_alpha'] = this.device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayoutCache['texture_etc_alpha']]
            });
            // ETC alpha mask + filter
            this.pipelineLayoutCache['filter_etc_alpha'] = this.device.createPipelineLayout({
                bindGroupLayouts: [this.bindGroupLayoutCache['texture_etc_alpha'], this.bindGroupLayoutCache['filter']]
            });
        }

        // ===================== 顶点缓冲布局 =====================

        private readonly vertexBufferLayout: GPUVertexBufferLayout = {
            arrayStride: 24, // 6 * 4bytes
            attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x2' as const },   // position
                { shaderLocation: 1, offset: 8, format: 'float32x2' as const },   // uv
                { shaderLocation: 2, offset: 16, format: 'unorm8x4' as const },   // color (RGBA packed)
                { shaderLocation: 3, offset: 20, format: 'float32' as const },    // texIndex (0..7)
            ]
        };

        // ===================== depthStencil描述 =====================

        private readonly depthStencilState: GPUDepthStencilState = {
            format: 'depth24plus-stencil8',
            depthWriteEnabled: false,
            depthCompare: 'always',
            stencilFront: {
                compare: 'always',
                failOp: 'keep',
                depthFailOp: 'keep',
                passOp: 'keep',
            },
            stencilBack: {
                compare: 'always',
                failOp: 'keep',
                depthFailOp: 'keep',
                passOp: 'keep',
            },
        };

        // ===================== 默认管线 =====================

         private createDefaultPipelines(): void {
             // 为每种blend模式创建texture/primitive管线
             // 注意：标准管线没有depthStencil（不使用stencil时），但由于RenderPass可能在任何时刻具有或不具有depthStencil，
             // WebGPU要求Pipeline必须明确声明其attachmentState。
             // 创建两套管线：一套不带depthStencil（用于纯颜色渲染），一套带depthStencil（兼容性更好）
             for (const blendName in WebGPURenderContext.blendModesForGPU) {
                 const blendState = WebGPURenderContext.blendModesForGPU[blendName];
                 
                 // 标准管线（不附加depthStencil，用于单纯的颜色渲染目标）
                 this.pipelineCache['texture_' + blendName] = this.device.createRenderPipeline({
                     layout: this.pipelineLayoutCache['texture'],
                     vertex: {
                         module: this.shaderModuleCache['default_vert'],
                         entryPoint: 'main',
                         buffers: [this.vertexBufferLayout],
                     },
                     fragment: {
                         module: this.shaderModuleCache['texture_frag'],
                         entryPoint: 'main',
                         targets: [{ format: this.preferredFormat, blend: blendState }],
                     },
                     primitive: { topology: 'triangle-list', cullMode: 'none' },
                 });

                 this.pipelineCache['primitive_' + blendName] = this.device.createRenderPipeline({
                     layout: this.pipelineLayoutCache['primitive'],
                     vertex: {
                         module: this.shaderModuleCache['default_vert'],
                         entryPoint: 'main',
                         buffers: [this.vertexBufferLayout],
                     },
                     fragment: {
                         module: this.shaderModuleCache['primitive_frag'],
                         entryPoint: 'main',
                         targets: [{ format: this.preferredFormat, blend: blendState }],
                     },
                     primitive: { topology: 'triangle-list', cullMode: 'none' },
                 });

                // ===== 带stencil的管线变体 =====
                // texture + stencil (stencilCompare=equal, stencilOp=keep)
                this.pipelineCache['texture_stencil_' + blendName] = this.device.createRenderPipeline({
                    layout: this.pipelineLayoutCache['texture'],
                    vertex: {
                        module: this.shaderModuleCache['default_vert'],
                        entryPoint: 'main',
                        buffers: [this.vertexBufferLayout],
                    },
                    fragment: {
                        module: this.shaderModuleCache['texture_frag'],
                        entryPoint: 'main',
                        targets: [{ format: this.preferredFormat, blend: blendState }],
                    },
                    primitive: { topology: 'triangle-list', cullMode: 'none' },
                    depthStencil: {
                        format: 'depth24plus-stencil8',
                        depthWriteEnabled: false,
                        depthCompare: 'always',
                        stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                        stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                    },
                });

                // primitive + stencil
                this.pipelineCache['primitive_stencil_' + blendName] = this.device.createRenderPipeline({
                    layout: this.pipelineLayoutCache['primitive'],
                    vertex: {
                        module: this.shaderModuleCache['default_vert'],
                        entryPoint: 'main',
                        buffers: [this.vertexBufferLayout],
                    },
                    fragment: {
                        module: this.shaderModuleCache['primitive_frag'],
                        entryPoint: 'main',
                        targets: [{ format: this.preferredFormat, blend: blendState }],
                    },
                    primitive: { topology: 'triangle-list', cullMode: 'none' },
                    depthStencil: {
                        format: 'depth24plus-stencil8',
                        depthWriteEnabled: false,
                        depthCompare: 'always',
                        stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                        stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                    },
                });

                // 8纹理合批管线（无stencil）
                this.pipelineCache['texture_batch_' + blendName] = this.device.createRenderPipeline({
                    layout: this.pipelineLayoutCache['texture_batch'],
                    vertex: {
                        module: this.shaderModuleCache['batch_vert'],
                        entryPoint: 'main',
                        buffers: [this.vertexBufferLayout],
                    },
                    fragment: {
                        module: this.shaderModuleCache['texture_batch_frag'],
                        entryPoint: 'main',
                        targets: [{ format: this.preferredFormat, blend: blendState }],
                    },
                    primitive: { topology: 'triangle-list', cullMode: 'none' },
                });

                // 8纹理合批管线（带stencil）
                this.pipelineCache['texture_batch_stencil_' + blendName] = this.device.createRenderPipeline({
                    layout: this.pipelineLayoutCache['texture_batch'],
                    vertex: {
                        module: this.shaderModuleCache['batch_vert'],
                        entryPoint: 'main',
                        buffers: [this.vertexBufferLayout],
                    },
                    fragment: {
                        module: this.shaderModuleCache['texture_batch_frag'],
                        entryPoint: 'main',
                        targets: [{ format: this.preferredFormat, blend: blendState }],
                    },
                    primitive: { topology: 'triangle-list', cullMode: 'none' },
                    depthStencil: {
                        format: 'depth24plus-stencil8',
                        depthWriteEnabled: false,
                        depthCompare: 'always',
                        stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                        stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                    },
                });
            }

            // ===== stencil push管线：写stencil(incr), 不写color =====
            this.pipelineCache['stencil_push'] = this.device.createRenderPipeline({
                layout: this.pipelineLayoutCache['primitive'],
                vertex: {
                    module: this.shaderModuleCache['default_vert'],
                    entryPoint: 'main',
                    buffers: [this.vertexBufferLayout],
                },
                fragment: {
                    module: this.shaderModuleCache['primitive_frag'],
                    entryPoint: 'main',
                    targets: [{ format: this.preferredFormat, writeMask: 0 }],  // colorMask全关
                },
                primitive: { topology: 'triangle-list', cullMode: 'none' },
                depthStencil: {
                    format: 'depth24plus-stencil8',
                    depthWriteEnabled: false,
                    depthCompare: 'always',
                    stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'increment-clamp' },
                    stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'increment-clamp' },
                },
            });

            // ===== stencil pop管线：写stencil(decr), 不写color =====
            this.pipelineCache['stencil_pop'] = this.device.createRenderPipeline({
                layout: this.pipelineLayoutCache['primitive'],
                vertex: {
                    module: this.shaderModuleCache['default_vert'],
                    entryPoint: 'main',
                    buffers: [this.vertexBufferLayout],
                },
                fragment: {
                    module: this.shaderModuleCache['primitive_frag'],
                    entryPoint: 'main',
                    targets: [{ format: this.preferredFormat, writeMask: 0 }],  // colorMask全关
                },
                primitive: { topology: 'triangle-list', cullMode: 'none' },
                depthStencil: {
                    format: 'depth24plus-stencil8',
                    depthWriteEnabled: false,
                    depthCompare: 'always',
                    stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'decrement-clamp' },
                    stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'decrement-clamp' },
                },
            });

            // ===== ETC alpha mask管线 =====
             const defaultBlendETC = WebGPURenderContext.blendModesForGPU["source-over"];
             
             // ETC alpha mask (不带stencil)
             this.pipelineCache['texture_etc_alpha_source-over'] = this.device.createRenderPipeline({
                 layout: this.pipelineLayoutCache['texture_etc_alpha'],
                 vertex: {
                     module: this.shaderModuleCache['default_vert'],
                     entryPoint: 'main',
                     buffers: [this.vertexBufferLayout],
                 },
                 fragment: {
                     module: this.shaderModuleCache['texture_etc_alphamask_frag'],
                     entryPoint: 'main',
                     targets: [{ format: this.preferredFormat, blend: defaultBlendETC }],
                 },
                 primitive: { topology: 'triangle-list', cullMode: 'none' },
             });
             
             // ETC alpha mask (带stencil)
             this.pipelineCache['texture_etc_alpha_source-over_stencil'] = this.device.createRenderPipeline({
                 layout: this.pipelineLayoutCache['texture_etc_alpha'],
                 vertex: {
                     module: this.shaderModuleCache['default_vert'],
                     entryPoint: 'main',
                     buffers: [this.vertexBufferLayout],
                 },
                 fragment: {
                     module: this.shaderModuleCache['texture_etc_alphamask_frag'],
                     entryPoint: 'main',
                     targets: [{ format: this.preferredFormat, blend: defaultBlendETC }],
                 },
                 primitive: { topology: 'triangle-list', cullMode: 'none' },
                 depthStencil: {
                     format: 'depth24plus-stencil8',
                     depthWriteEnabled: false,
                     depthCompare: 'always',
                     stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                     stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                 },
             });
             
             // ETC alpha mask + colorTransform filter (不带stencil)
             this.pipelineCache['filter_colorTransform_etc_alpha'] = this.device.createRenderPipeline({
                 layout: this.pipelineLayoutCache['filter_etc_alpha'],
                 vertex: {
                     module: this.shaderModuleCache['default_vert'],
                     entryPoint: 'main',
                     buffers: [this.vertexBufferLayout],
                 },
                 fragment: {
                     module: this.shaderModuleCache['colorTransform_etc_alphamask_frag'],
                     entryPoint: 'main',
                     targets: [{ format: this.preferredFormat, blend: defaultBlendETC }],
                 },
                 primitive: { topology: 'triangle-list', cullMode: 'none' },
             });
             
             // ETC alpha mask + colorTransform filter (带stencil)
             this.pipelineCache['filter_colorTransform_etc_alpha_stencil'] = this.device.createRenderPipeline({
                 layout: this.pipelineLayoutCache['filter_etc_alpha'],
                 vertex: {
                     module: this.shaderModuleCache['default_vert'],
                     entryPoint: 'main',
                     buffers: [this.vertexBufferLayout],
                 },
                 fragment: {
                     module: this.shaderModuleCache['colorTransform_etc_alphamask_frag'],
                     entryPoint: 'main',
                     targets: [{ format: this.preferredFormat, blend: defaultBlendETC }],
                 },
                 primitive: { topology: 'triangle-list', cullMode: 'none' },
                 depthStencil: {
                     format: 'depth24plus-stencil8',
                     depthWriteEnabled: false,
                     depthCompare: 'always',
                     stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                     stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                 },
             });
         }

        // ===================== 滤镜管线 =====================

        private createFilterPipelines(): void {
            const defaultBlend = WebGPURenderContext.blendModesForGPU["source-over"];
            const filterShaders = ['colorTransform_frag', 'blur_frag', 'glow_frag'];

            for (const shaderName of filterShaders) {
                const pipelineKey = 'filter_' + shaderName;
                this.pipelineCache[pipelineKey] = this.device.createRenderPipeline({
                    layout: this.pipelineLayoutCache['filter'],
                    vertex: {
                        module: this.shaderModuleCache['default_vert'],
                        entryPoint: 'main',
                        buffers: [this.vertexBufferLayout],
                    },
                    fragment: {
                        module: this.shaderModuleCache[shaderName],
                        entryPoint: 'main',
                        targets: [{ format: this.preferredFormat, blend: defaultBlend }],
                    },
                    primitive: { topology: 'triangle-list', cullMode: 'none' },
                });

                // stencil变体
                this.pipelineCache[pipelineKey + '_stencil'] = this.device.createRenderPipeline({
                    layout: this.pipelineLayoutCache['filter'],
                    vertex: {
                        module: this.shaderModuleCache['default_vert'],
                        entryPoint: 'main',
                        buffers: [this.vertexBufferLayout],
                    },
                    fragment: {
                        module: this.shaderModuleCache[shaderName],
                        entryPoint: 'main',
                        targets: [{ format: this.preferredFormat, blend: defaultBlend }],
                    },
                    primitive: { topology: 'triangle-list', cullMode: 'none' },
                    depthStencil: {
                        format: 'depth24plus-stencil8',
                        depthWriteEnabled: false,
                        depthCompare: 'always',
                        stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                        stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                    },
                });
            }
        }

        public getTexturePipeline(blendMode: string, useStencil: boolean = false): GPURenderPipeline {
            let key = useStencil ? 'texture_stencil_' + blendMode : 'texture_' + blendMode;
            return this.pipelineCache[key] || this.pipelineCache[useStencil ? 'texture_stencil_source-over' : 'texture_source-over'];
        }

        public getTextureBatchPipeline(blendMode: string, useStencil: boolean = false): GPURenderPipeline {
            let key = useStencil ? 'texture_batch_stencil_' + blendMode : 'texture_batch_' + blendMode;
            return this.pipelineCache[key] || this.pipelineCache[useStencil ? 'texture_batch_stencil_source-over' : 'texture_batch_source-over'];
        }

        public getPrimitivePipeline(blendMode: string, useStencil: boolean = false): GPURenderPipeline {
            let key = useStencil ? 'primitive_stencil_' + blendMode : 'primitive_' + blendMode;
            return this.pipelineCache[key] || this.pipelineCache[useStencil ? 'primitive_stencil_source-over' : 'primitive_source-over'];
        }

        /**
         * 判断 CustomFilter 是否提供了有效的 WGSL 片段着色器
         */
        private getCustomWGSLFragment(filter: Filter): string {
            if (!filter || filter.type !== "custom") return null;
            const cf = filter as CustomFilter;
            if (cf.$wgslFragmentSrc) return cf.$wgslFragmentSrc;
            if (cf.$fragmentSrc && cf.$fragmentSrc.indexOf('@fragment') !== -1) return cf.$fragmentSrc;
            return null;
        }

        /**
         * 根据filter类型获取对应的pipeline（支持内置滤镜及配置了WGSL的CustomFilter）
         */
         public getFilterPipeline(filter: Filter, useStencil: boolean = false, blendMode: string = "source-over"): GPURenderPipeline {
             const validBlend = WebGPURenderContext.blendModesForGPU[blendMode] ? blendMode : "source-over";

             if (filter.type === "custom") {
                 const fragCode = this.getCustomWGSLFragment(filter);
                 if (!fragCode || !this.device) {
                     return this.getTexturePipeline(validBlend, useStencil);
                 }
                 const cf = filter as CustomFilter;
                 const shaderKey = cf.$shaderKey || 'custom_default';
                 const pipeKey = 'filter_custom_' + shaderKey + '_' + validBlend + (useStencil ? '_stencil' : '');
                 let pipeline = this.pipelineCache[pipeKey];
                 if (!pipeline) {
                     const vertCode = cf.$wgslVertexSrc || (cf.$vertexSrc && cf.$vertexSrc.indexOf('@vertex') !== -1 ? cf.$vertexSrc : null);
                     let vertModule = this.shaderModuleCache['default_vert'];
                     if (vertCode) {
                         const vKey = 'custom_v_' + shaderKey;
                         vertModule = this.shaderModuleCache[vKey] || (this.shaderModuleCache[vKey] = this.device.createShaderModule({ code: vertCode }));
                     }
                     const fKey = 'custom_f_' + shaderKey;
                     const fragModule = this.shaderModuleCache[fKey] || (this.shaderModuleCache[fKey] = this.device.createShaderModule({ code: fragCode }));
                     const desc: GPURenderPipelineDescriptor = {
                         layout: this.pipelineLayoutCache['filter'],
                         vertex: {
                             module: vertModule,
                             entryPoint: 'main',
                             buffers: [this.vertexBufferLayout],
                         },
                         fragment: {
                             module: fragModule,
                             entryPoint: 'main',
                             targets: [{ format: this.preferredFormat, blend: WebGPURenderContext.blendModesForGPU[validBlend] }],
                         },
                         primitive: { topology: 'triangle-list', cullMode: 'none' },
                     };
                     if (useStencil) {
                         desc.depthStencil = {
                             format: 'depth24plus-stencil8',
                             depthWriteEnabled: false,
                             depthCompare: 'always',
                             stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                             stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                         };
                     }
                     pipeline = this.device.createRenderPipeline(desc);
                     this.pipelineCache[pipeKey] = pipeline;
                 }
                 return pipeline;
             }

             let shaderName: string;
             if (filter.type === "colorTransform") {
                 shaderName = 'colorTransform_frag';
             } else if (filter.type === "blurX" || filter.type === "blurY") {
                 shaderName = 'blur_frag';
             } else if (filter.type === "glow") {
                 shaderName = 'glow_frag';
             } else {
                 return this.getTexturePipeline(validBlend, useStencil);
             }
             const key = validBlend === "source-over"
                 ? ('filter_' + shaderName + (useStencil ? '_stencil' : ''))
                 : ('filter_' + shaderName + '_' + validBlend + (useStencil ? '_stencil' : ''));
             let pipeline = this.pipelineCache[key];
             if (!pipeline && this.device && this.shaderModuleCache[shaderName]) {
                 const desc: GPURenderPipelineDescriptor = {
                     layout: this.pipelineLayoutCache['filter'],
                     vertex: {
                         module: this.shaderModuleCache['default_vert'],
                         entryPoint: 'main',
                         buffers: [this.vertexBufferLayout],
                     },
                     fragment: {
                         module: this.shaderModuleCache[shaderName],
                         entryPoint: 'main',
                         targets: [{ format: this.preferredFormat, blend: WebGPURenderContext.blendModesForGPU[validBlend] }],
                     },
                     primitive: { topology: 'triangle-list', cullMode: 'none' },
                 };
                 if (useStencil) {
                     desc.depthStencil = {
                         format: 'depth24plus-stencil8',
                         depthWriteEnabled: false,
                         depthCompare: 'always',
                         stencilFront: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                         stencilBack: { compare: 'equal', failOp: 'keep', depthFailOp: 'keep', passOp: 'keep' },
                     };
                 }
                 pipeline = this.device.createRenderPipeline(desc);
                 this.pipelineCache[key] = pipeline;
             }
             if (!pipeline) {
                 pipeline = this.getTexturePipeline(validBlend, useStencil);
             }
             return pipeline;
         }

        /**
         * 填充filter uniform buffer并返回对应的bind group（每个filter使用独立256字节槽位）
         */
        private createFilterBindGroup(filter: Filter, textureWidth: number, textureHeight: number): GPUBindGroup {
            const uniformData = this.buildFilterUniformData(filter, textureWidth, textureHeight);
            if (!uniformData) return null;

            let buffer = this.filterUniformBuffer;
            let offset = 0;
            if (this.filterUniformSlot < WebGPURenderContext.FILTER_UNIFORM_MAX_SLOTS) {
                offset = this.filterUniformSlot * WebGPURenderContext.FILTER_UNIFORM_STRIDE;
                this.filterUniformSlot++;
                this.device.queue.writeBuffer(buffer, offset, uniformData);
            } else {
                // 超出单帧槽位上限时创建临时uniform buffer，下帧销毁
                buffer = this.device.createBuffer({
                    size: Math.max(256, (uniformData.byteLength + 3) & ~3),
                    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
                });
                this.device.queue.writeBuffer(buffer, 0, uniformData);
                this.tempBuffersToDestroy.push(buffer);
            }

            return this.device.createBindGroup({
                layout: this.bindGroupLayoutCache['filter'],
                entries: [
                    { binding: 0, resource: { buffer: buffer, offset: offset, size: uniformData.byteLength } },
                ]
            });
        }

        /**
         * 构建filter uniform数据
         */
        private buildFilterUniformData(filter: Filter, textureWidth: number, textureHeight: number): Float32Array {
            const filterScale = filter.$uniforms.$filterScale || 1;

            if (filter.type === "colorTransform") {
                // ColorMatrix: mat4x4(16 floats) + colorAdd(4 floats) = 80 bytes
                const data = new Float32Array(20);
                const matrix = filter.$uniforms.matrix;
                const colorAdd = filter.$uniforms.colorAdd;
                if (matrix) {
                    for (let i = 0; i < 16; i++) {
                        data[i] = matrix[i];
                    }
                }
                if (colorAdd) {
                    data[16] = colorAdd.x !== undefined ? colorAdd.x : (colorAdd[0] || 0);
                    data[17] = colorAdd.y !== undefined ? colorAdd.y : (colorAdd[1] || 0);
                    data[18] = colorAdd.z !== undefined ? colorAdd.z : (colorAdd[2] || 0);
                    data[19] = colorAdd.w !== undefined ? colorAdd.w : (colorAdd[3] || 0);
                }
                return data;
            } else if (filter.type === "blurX" || filter.type === "blurY") {
                // BlurUniforms: blur(2) + padding(2) + uTextureSize(2) + padding(2) = 32 bytes
                const data = new Float32Array(8);
                const blur = filter.$uniforms.blur;
                if (blur) {
                    data[0] = (blur.x !== undefined ? blur.x : 0) * filterScale;
                    data[1] = (blur.y !== undefined ? blur.y : 0) * filterScale;
                }
                data[4] = textureWidth;
                data[5] = textureHeight;
                return data;
            } else if (filter.type === "glow") {
                return this.buildGlowUniformData(filter, textureWidth, textureHeight, filterScale);
            } else if (filter.type === "custom") {
                return this.buildCustomUniformData(filter as CustomFilter, textureWidth, textureHeight);
            }
            return null;
        }

        /**
         * 打包 CustomFilter 的 uniform 数据（16字节对齐，供 group(1) binding(0) 读取）
         */
        private buildCustomUniformData(filter: CustomFilter, textureWidth: number, textureHeight: number): Float32Array {
            const uniforms = filter.$uniforms || {};
            const keys = filter.$wgslUniformLayout || Object.keys(uniforms);
            const values: number[] = [];
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                if (k.charAt(0) === '$') continue;
                if (k === 'uTextureSize') {
                    values.push(textureWidth, textureHeight);
                    continue;
                }
                const v = uniforms[k];
                if (typeof v === 'number') {
                    values.push(v);
                } else if (Array.isArray(v) || ArrayBuffer.isView(v)) {
                    const arr = v as ArrayLike<number>;
                    for (let j = 0; j < arr.length; j++) {
                        values.push(arr[j]);
                    }
                } else if (v && typeof v === 'object') {
                    if (v.x !== undefined) values.push(v.x);
                    if (v.y !== undefined) values.push(v.y);
                    if (v.z !== undefined) values.push(v.z);
                    if (v.w !== undefined) values.push(v.w);
                }
            }
            // 对齐到至少4个float（16字节）且为4的倍数
            const floatCount = Math.max(4, Math.ceil(values.length / 4) * 4);
            const data = new Float32Array(floatCount);
            for (let i = 0; i < values.length; i++) {
                data[i] = values[i];
            }
            return data;
        }

        private buildGlowUniformData(filter: Filter, textureWidth: number, textureHeight: number, filterScale: number): Float32Array {
            const data = new Float32Array(20); // 80 bytes
            const u = filter.$uniforms;
            const c = u.color;
            data[0] = (u.dist || 0) * filterScale;                                  // dist
            data[1] = u.angle || 0;                                                 // angle
            // data[2], data[3] = padding0
            data[4] = c ? (c.x !== undefined ? c.x : (c[0] || 0)) : 0;              // color.r
            data[5] = c ? (c.y !== undefined ? c.y : (c[1] || 0)) : 0;              // color.g
            data[6] = c ? (c.z !== undefined ? c.z : (c[2] || 0)) : 0;              // color.b
            data[7] = c ? (c.w !== undefined ? c.w : (c[3] || 0)) : 0;              // color.a
            data[8] = u.alpha !== undefined ? u.alpha : 1;                          // alpha
            data[9] = (u.blurX || 0) * filterScale;                                 // blurX
            data[10] = (u.blurY || 0) * filterScale;                                // blurY
            data[11] = u.strength || 0;                                             // strength
            data[12] = u.inner || 0;                                                // inner
            data[13] = u.knockout || 0;                                             // knockout
            data[14] = u.hideObject || 0;                                           // hideObject
            data[15] = 0;                                                           // padding1
            data[16] = textureWidth;                                                // uTextureSize.x
            data[17] = textureHeight;                                               // uTextureSize.y
            data[18] = 0;                                                           // padding2.x
            data[19] = 0;                                                           // padding2.y
            return data;
        }

        // ===================== 默认空纹理 =====================

        private createDefaultEmptyTexture(): void {
            const size = 16;
            this._defaultEmptyTexture = this.device.createTexture({
                size: { width: size, height: size },
                format: this.preferredFormat,
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            this._defaultEmptyTexture["_deviceEpoch"] = this.deviceEpoch;
            this._defaultEmptyTextureView = this._defaultEmptyTexture.createView();

            const canvas = egret.sys.createCanvas(size, size);
            const ctx = egret.sys.getContext2d(canvas);
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, size, size);
            const imageData = ctx.getImageData(0, 0, size, size);
            this.device.queue.writeTexture(
                { texture: this._defaultEmptyTexture },
                imageData.data.buffer,
                { bytesPerRow: size * 4, rowsPerImage: size },
                { width: size, height: size }
            );
        }

        public get defaultEmptyTexture(): GPUTexture { return this._defaultEmptyTexture; }
        public get defaultEmptyTextureView(): GPUTextureView { return this._defaultEmptyTextureView; }

        // ===================== BindGroup 缓存 =====================

        /**
         * 获取或创建primitive bind group（基于动态偏移uniform，单device生命周期内永久复用）
         */
        private getPrimitiveBindGroup(): GPUBindGroup {
            if (!this._primitiveBindGroup) {
                this._primitiveBindGroup = this.device.createBindGroup({
                    layout: this.bindGroupLayoutCache['primitive'],
                    entries: [
                        { binding: 0, resource: { buffer: this.uniformBuffer, offset: 0, size: 16 } },
                    ]
                });
            }
            return this._primitiveBindGroup;
        }

        /**
         * 获取或创建纹理bind group（按纹理+采样模式跨帧缓存，纹理销毁时通过deleteGPUTexture清理）
         */
        private getTextureBindGroup(texture: GPUTexture, smoothing: boolean): GPUBindGroup {
            const useLinear = smoothing !== false;
            const cache = useLinear ? this._textureBindGroupLinear : this._textureBindGroupNearest;
            let bindGroup = cache.get(texture);
            if (!bindGroup) {
                const sampler = useLinear ? this.samplerCache['linear'] : this.samplerCache['nearest'];
                const textureView = this.getTextureView(texture);
                bindGroup = this.device.createBindGroup({
                    layout: this.bindGroupLayoutCache['texture'],
                    entries: [
                        { binding: 0, resource: { buffer: this.uniformBuffer, offset: 0, size: 16 } },
                        { binding: 1, resource: sampler },
                        { binding: 2, resource: textureView },
                    ]
                });
                cache.set(texture, bindGroup);
            }
            return bindGroup;
        }

        private getTextureId(texture: GPUTexture): number {
            let id: number = texture["_gpuTexId"];
            if (!id) {
                id = this._nextGpuTexId++;
                texture["_gpuTexId"] = id;
            }
            return id;
        }

        /**
         * 获取或创建8纹理合批BindGroup（基于纹理ID+采样模式的LRU缓存，避免每帧重复createBindGroup）
         */
        private getBatchBindGroup(textures: GPUTexture[], texCount: number, smoothing: boolean): GPUBindGroup {
            const useLinear = smoothing !== false;
            const fallbackView = this.defaultEmptyTextureView;
            const t0 = (0 < texCount && textures[0] && (textures[0]["_deviceEpoch"] === undefined || textures[0]["_deviceEpoch"] === this.deviceEpoch)) ? textures[0] : null;
            const t1 = (1 < texCount && textures[1] && (textures[1]["_deviceEpoch"] === undefined || textures[1]["_deviceEpoch"] === this.deviceEpoch)) ? textures[1] : null;
            const t2 = (2 < texCount && textures[2] && (textures[2]["_deviceEpoch"] === undefined || textures[2]["_deviceEpoch"] === this.deviceEpoch)) ? textures[2] : null;
            const t3 = (3 < texCount && textures[3] && (textures[3]["_deviceEpoch"] === undefined || textures[3]["_deviceEpoch"] === this.deviceEpoch)) ? textures[3] : null;
            const t4 = (4 < texCount && textures[4] && (textures[4]["_deviceEpoch"] === undefined || textures[4]["_deviceEpoch"] === this.deviceEpoch)) ? textures[4] : null;
            const t5 = (5 < texCount && textures[5] && (textures[5]["_deviceEpoch"] === undefined || textures[5]["_deviceEpoch"] === this.deviceEpoch)) ? textures[5] : null;
            const t6 = (6 < texCount && textures[6] && (textures[6]["_deviceEpoch"] === undefined || textures[6]["_deviceEpoch"] === this.deviceEpoch)) ? textures[6] : null;
            const t7 = (7 < texCount && textures[7] && (textures[7]["_deviceEpoch"] === undefined || textures[7]["_deviceEpoch"] === this.deviceEpoch)) ? textures[7] : null;

            const key = (useLinear ? "L:" : "N:") +
                (t0 ? this.getTextureId(t0) : 0) + "," +
                (t1 ? this.getTextureId(t1) : 0) + "," +
                (t2 ? this.getTextureId(t2) : 0) + "," +
                (t3 ? this.getTextureId(t3) : 0) + "," +
                (t4 ? this.getTextureId(t4) : 0) + "," +
                (t5 ? this.getTextureId(t5) : 0) + "," +
                (t6 ? this.getTextureId(t6) : 0) + "," +
                (t7 ? this.getTextureId(t7) : 0);

            let bindGroup = this._batchBindGroupCache.get(key);
            if (bindGroup) {
                // 刷新LRU顺序
                this._batchBindGroupCache.delete(key);
                this._batchBindGroupCache.set(key, bindGroup);
                return bindGroup;
            }

            const sampler = useLinear ? this.samplerCache['linear'] : this.samplerCache['nearest'];
            bindGroup = this.device.createBindGroup({
                layout: this.bindGroupLayoutCache['texture_batch'],
                entries: [
                    { binding: 0, resource: { buffer: this.uniformBuffer, offset: 0, size: 16 } },
                    { binding: 1, resource: sampler },
                    { binding: 2, resource: t0 ? this.getTextureView(t0) : fallbackView },
                    { binding: 3, resource: t1 ? this.getTextureView(t1) : fallbackView },
                    { binding: 4, resource: t2 ? this.getTextureView(t2) : fallbackView },
                    { binding: 5, resource: t3 ? this.getTextureView(t3) : fallbackView },
                    { binding: 6, resource: t4 ? this.getTextureView(t4) : fallbackView },
                    { binding: 7, resource: t5 ? this.getTextureView(t5) : fallbackView },
                    { binding: 8, resource: t6 ? this.getTextureView(t6) : fallbackView },
                    { binding: 9, resource: t7 ? this.getTextureView(t7) : fallbackView },
                ]
            });
            if (this._batchBindGroupCache.size >= WebGPURenderContext.BATCH_BINDGROUP_CACHE_MAX) {
                const oldestKey = this._batchBindGroupCache.keys().next().value;
                if (oldestKey !== undefined) {
                    this._batchBindGroupCache.delete(oldestKey);
                }
            }
            this._batchBindGroupCache.set(key, bindGroup);
            return bindGroup;
        }

        // ===================== Buffer 栈管理 =====================

        public pushBuffer(buffer: WebGPURenderBuffer): void {
            
            this.$bufferStack.push(buffer);
            if (buffer != this.currentBuffer) {
                
                this.drawCmdManager.pushActivateBuffer(buffer);
            }
            this.currentBuffer = buffer;
        }

        public popBuffer(): void {
            if (this.$bufferStack.length <= 1) {
                return;
            }
            let buffer = this.$bufferStack.pop();
            let lastBuffer = this.$bufferStack[this.$bufferStack.length - 1];
            if (buffer != lastBuffer) {
                this.drawCmdManager.pushActivateBuffer(lastBuffer);
            }
            this.currentBuffer = lastBuffer;
        }

        // ===================== 渲染尺寸 =====================

        public onResize(width?: number, height?: number): void {
            width = width || this.surface.width;
            height = height || this.surface.height;
            
            this.projectionX = width / 2;
            this.projectionY = -height / 2;
        }

        public resize(width: number, height: number, useMaxSize?: boolean): void {
            egret.sys.resizeContext(this, width, height, useMaxSize);
        }

        public destroy(): void {
            this.surface.width = this.surface.height = 0;
            // 释放GPU资源
            if (this.vertexGPUBuffer) {
                this.vertexGPUBuffer.destroy();
                this.vertexGPUBuffer = null;
            }
            if (this.indexGPUBuffer) {
                this.indexGPUBuffer.destroy();
                this.indexGPUBuffer = null;
            }
            if (this.uniformBuffer) {
                this.uniformBuffer.destroy();
                this.uniformBuffer = null;
            }
            if (this.filterUniformBuffer) {
                this.filterUniformBuffer.destroy();
                this.filterUniformBuffer = null;
            }
            if (this._defaultEmptyTexture) {
                this._defaultEmptyTexture.destroy();
                this._defaultEmptyTexture = null;
                this._defaultEmptyTextureView = null;
            }
            this.textureViewCache.clear();
            this._textureBindGroupLinear.clear();
            this._textureBindGroupNearest.clear();
            this._batchBindGroupCache.clear();
            this._primitiveBindGroup = null;
            this._initialized = false;
            if (this.device) {
                this.device.destroy();
                this.device = null;
            }
        }

        // ===================== 绘图指令 =====================

        public setGlobalCompositeOperation(value: string): void {
            this.drawCmdManager.pushSetBlend(value);
        }

        public drawImage(image: BitmapData,
            sourceX: number, sourceY: number, sourceWidth: number, sourceHeight: number,
            destX: number, destY: number, destWidth: number, destHeight: number,
            imageSourceWidth: number, imageSourceHeight: number, rotated: boolean, smoothing?: boolean): void {
            let buffer = this.currentBuffer;
            if (this.contextLost || !image || !buffer) {
                return;
            }

            let gpuTexture: GPUTexture;
            if (image["texture"] || (image.source && image.source["texture"])) {
                // RenderTarget 纹理（RenderTexture / cacheAsBitmap）
                gpuTexture = image["texture"] || image.source["texture"];
            } else {
                const atlasEntry = DynamicAtlasManager.getOrInsertWebGPU(this, image, imageSourceWidth, imageSourceHeight);
                if (atlasEntry) {
                    gpuTexture = atlasEntry.texture;
                    sourceX += atlasEntry.x;
                    sourceY += atlasEntry.y;
                    imageSourceWidth = atlasEntry.pageWidth;
                    imageSourceHeight = atlasEntry.pageHeight;
                } else if (image["gpuTexture"] && image["gpuTexture"]["_deviceEpoch"] === this.deviceEpoch) {
                    gpuTexture = image["gpuTexture"];
                } else if (!image.source && !image.hasCompressed2d()) {
                    return;
                } else {
                    gpuTexture = this.getGPUTexture(image);
                }
            }

            if (!gpuTexture) {
                return;
            }

            this.drawTexture(gpuTexture,
                sourceX, sourceY, sourceWidth, sourceHeight,
                destX, destY, destWidth, destHeight,
                imageSourceWidth, imageSourceHeight,
                undefined, undefined, undefined, undefined, rotated, smoothing);
        }

        public drawMesh(image: BitmapData,
            sourceX: number, sourceY: number, sourceWidth: number, sourceHeight: number,
            destX: number, destY: number, destWidth: number, destHeight: number,
            imageSourceWidth: number, imageSourceHeight: number,
            meshUVs: number[], meshVertices: number[], meshIndices: number[], bounds: Rectangle, rotated: boolean, smoothing: boolean): void {
            let buffer = this.currentBuffer;
            if (this.contextLost || !image || !buffer) {
                return;
            }

            let gpuTexture: GPUTexture;
            if (image["texture"] || (image.source && image.source["texture"])) {
                // RenderTarget 纹理（RenderTexture / cacheAsBitmap）
                gpuTexture = image["texture"] || image.source["texture"];
            } else {
                const atlasEntry = DynamicAtlasManager.getOrInsertWebGPU(this, image, imageSourceWidth, imageSourceHeight);
                if (atlasEntry) {
                    gpuTexture = atlasEntry.texture;
                    sourceX += atlasEntry.x;
                    sourceY += atlasEntry.y;
                    imageSourceWidth = atlasEntry.pageWidth;
                    imageSourceHeight = atlasEntry.pageHeight;
                } else if (image["gpuTexture"] && image["gpuTexture"]["_deviceEpoch"] === this.deviceEpoch) {
                    gpuTexture = image["gpuTexture"];
                } else if (!image.source && !image.hasCompressed2d()) {
                    return;
                } else {
                    gpuTexture = this.getGPUTexture(image);
                }
            }

            if (!gpuTexture) {
                return;
            }

            this.drawTexture(gpuTexture,
                sourceX, sourceY, sourceWidth, sourceHeight,
                destX, destY, destWidth, destHeight,
                imageSourceWidth, imageSourceHeight, meshUVs, meshVertices, meshIndices, bounds, rotated, smoothing);
        }

        public drawTexture(texture: GPUTexture,
            sourceX: number, sourceY: number, sourceWidth: number, sourceHeight: number,
            destX: number, destY: number, destWidth: number, destHeight: number,
            textureWidth: number, textureHeight: number,
            meshUVs?: number[], meshVertices?: number[], meshIndices?: number[], bounds?: Rectangle, rotated?: boolean, smoothing?: boolean): void {
            let buffer = this.currentBuffer;
            if (this.contextLost || !texture || !buffer) {
                return;
            }

            if (meshVertices && meshIndices) {
                if (this.vao.reachMaxSize(meshVertices.length / 2, meshIndices.length)) {
                    this.$drawWebGPU();
                }
            } else {
                if (this.vao.reachMaxSize()) {
                    this.$drawWebGPU();
                }
            }

            if (meshUVs) {
                this.vao.changeToMeshIndices();
            }

            let count = meshIndices ? meshIndices.length / 3 : 2;
            let useLinear = smoothing !== undefined ? smoothing : (texture["smoothing"] !== false);
            let texIndex = this.drawCmdManager.pushDrawTexture(texture, count, this.$filter, textureWidth, textureHeight, useLinear);
            buffer.currentTexture = texture;
            this.vao.cacheArrays(buffer, sourceX, sourceY, sourceWidth, sourceHeight,
                destX, destY, destWidth, destHeight, textureWidth, textureHeight,
                meshUVs, meshVertices, meshIndices, rotated, texIndex);
        }

        public drawRect(x: number, y: number, width: number, height: number): void {
            let buffer = this.currentBuffer;
            if (this.contextLost || !buffer) {
                return;
            }
            if (this.vao.reachMaxSize()) {
                this.$drawWebGPU();
            }
            this.drawCmdManager.pushDrawRect();
            buffer.currentTexture = null;
            this.vao.cacheArrays(buffer, 0, 0, width, height, x, y, width, height, width, height);
        }

        public pushMask(x: number, y: number, width: number, height: number): void {
            let buffer = this.currentBuffer;
            if (this.contextLost || !buffer) {
                return;
            }
            buffer.$stencilList.push({ x, y, width, height });
            if (this.vao.reachMaxSize()) {
                this.$drawWebGPU();
            }
            this.drawCmdManager.pushPushMask();
            buffer.currentTexture = null;
            this.vao.cacheArrays(buffer, 0, 0, width, height, x, y, width, height, width, height);
        }

        public popMask(): void {
            let buffer = this.currentBuffer;
            if (this.contextLost || !buffer) {
                return;
            }
            let mask = buffer.$stencilList.pop();
            if (this.vao.reachMaxSize()) {
                this.$drawWebGPU();
            }
            this.drawCmdManager.pushPopMask();
            buffer.currentTexture = null;
            this.vao.cacheArrays(buffer, 0, 0, mask.width, mask.height, mask.x, mask.y, mask.width, mask.height, mask.width, mask.height);
        }

        public clear(): void {
            this.drawCmdManager.pushClearColor();
        }

        public clearRect(x: number, y: number, width: number, height: number): void {
            if (x != 0 || y != 0 || width != this.surface.width || height != this.surface.height) {
                let buffer = this.currentBuffer;
                if (buffer.$hasScissor) {
                    this.setGlobalCompositeOperation("destination-out");
                    this.drawRect(x, y, width, height);
                    this.setGlobalCompositeOperation("source-over");
                } else {
                    let m = buffer.globalMatrix;
                    if (m.b == 0 && m.c == 0) {
                        x = x * m.a + m.tx;
                        y = y * m.d + m.ty;
                        width = width * m.a;
                        height = height * m.d;
                        // 移除残留的 WebGL 坐标系翻转，直接使用正确的 top-left y坐标
                        this.enableScissor(x, y, width, height);
                        this.clear();
                        this.disableScissor();
                    } else {
                        this.setGlobalCompositeOperation("destination-out");
                        this.drawRect(x, y, width, height);
                        this.setGlobalCompositeOperation("source-over");
                    }
                }
            } else {
                this.clear();
            }
        }

        public $scissorState: boolean = false;

        public enableScissor(x: number, y: number, width: number, height: number): void {
            let buffer = this.currentBuffer;
            this.drawCmdManager.pushEnableScissor(x, y, width, height);
            buffer.$hasScissor = true;
        }

        public disableScissor(): void {
            let buffer = this.currentBuffer;
            this.drawCmdManager.pushDisableScissor();
            buffer.$hasScissor = false;
        }

        public enableStencilTest(): void { }
        public disableStencilTest(): void { }
        public enableScissorTest(rect: egret.Rectangle): void { }
        public disableScissorTest(): void { }

        public getPixels(x: number, y: number, width: number, height: number, pixels: Uint8Array): void {
            // WebGPU中像素读取是异步的，同步接口保持API兼容
        }

        // ===================== 纹理管理 =====================

         public createTexture(bitmapData: BitmapData | HTMLCanvasElement): GPUTexture {
             if (!this.device) return null;
 
             let source: HTMLImageElement | HTMLCanvasElement;
             let width: number, height: number;
 
             if (bitmapData instanceof HTMLCanvasElement) {
                 source = bitmapData;
                 width = bitmapData.width;
                 height = bitmapData.height;
             } else {
                 source = bitmapData.source;
                 width = bitmapData.width;
                 height = bitmapData.height;
             }
 
             if (!source || width <= 0 || height <= 0) return null;
 
             const texture = this.device.createTexture({
                 size: { width, height },
                 format: this.preferredFormat,
                 usage: GPUTextureUsage.TEXTURE_BINDING |
                     GPUTextureUsage.COPY_DST |
                     GPUTextureUsage.RENDER_ATTACHMENT,
             });
 
             // 标记纹理为预乘alpha，与WebGL行为保持一致，并记录所属device代数
             texture[UNPACK_PREMULTIPLY_ALPHA_WEBGL] = true;
             texture["_deviceEpoch"] = this.deviceEpoch;
 
             // HTMLImageElement 需要确保已加载，其余外部图像源（HTMLCanvasElement / ImageBitmap / OffscreenCanvas 等）直接上传
             if (source instanceof HTMLImageElement) {
                 if (source.complete && source.naturalWidth > 0 && source.naturalHeight > 0) {
                     this.device.queue.copyExternalImageToTexture(
                         { source: source },
                         { texture: texture, premultipliedAlpha: true },
                         { width, height }
                     );
                 } else {
                     const onLoadHandler = () => {
                         this.device.queue.copyExternalImageToTexture(
                             { source: source },
                             { texture: texture, premultipliedAlpha: true },
                             { width, height }
                         );
                         source.removeEventListener('load', onLoadHandler);
                     };
                     source.addEventListener('load', onLoadHandler);
                 }
             } else {
                 this.device.queue.copyExternalImageToTexture(
                     { source: source as any },
                     { texture: texture, premultipliedAlpha: true },
                     { width, height }
                 );
             }
 
             return texture;
         }

        public updateTexture(texture: GPUTexture, bitmapData: BitmapData | HTMLCanvasElement): GPUTexture {
            if (!this.device || !texture) return texture;

            let source: HTMLImageElement | HTMLCanvasElement;
            let width: number, height: number;

            if (bitmapData instanceof HTMLCanvasElement) {
                source = bitmapData;
                width = bitmapData.width;
                height = bitmapData.height;
            } else {
                source = (bitmapData as BitmapData).source;
                width = (bitmapData as BitmapData).width;
                height = (bitmapData as BitmapData).height;
            }

            if (!source) return texture;

            // 检查纹理尺寸是否匹配，不匹配则需要重新创建
            if (texture.width !== width || texture.height !== height) {
                this.deleteGPUTexture(texture);
                texture = this.createTexture(bitmapData);
                return texture;
            }

            this.device.queue.copyExternalImageToTexture(
                { source: source as any },
                { texture: texture, premultipliedAlpha: true },
                { width, height }
            );
            return texture;
        }

        /**
         * 将 GL 压缩纹理内部格式映射为 WebGPU GPUTextureFormat 与块尺寸
         */
        private mapGLCompressedFormatToWebGPU(glInternalFormat: number): { format: GPUTextureFormat, feature: string, blockWidth: number, blockHeight: number, bytesPerBlock: number } {
            switch (glInternalFormat) {
                case 0x8D64: // COMPRESSED_RGB_ETC1_WEBGL (ETC2硬件向下兼容ETC1)
                case 0x9274: // COMPRESSED_RGB8_ETC2
                    return { format: 'etc2-rgb8unorm' as GPUTextureFormat, feature: 'texture-compression-etc2', blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 };
                case 0x9278: // COMPRESSED_RGBA8_ETC2_EAC
                    return { format: 'etc2-rgba8unorm' as GPUTextureFormat, feature: 'texture-compression-etc2', blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 };
                case 0x83F0: // COMPRESSED_RGB_S3TC_DXT1_EXT
                case 0x83F1: // COMPRESSED_RGBA_S3TC_DXT1_EXT
                    return { format: 'bc1-rgba-unorm' as GPUTextureFormat, feature: 'texture-compression-bc', blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 };
                case 0x83F2: // COMPRESSED_RGBA_S3TC_DXT3_EXT
                    return { format: 'bc2-rgba-unorm' as GPUTextureFormat, feature: 'texture-compression-bc', blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 };
                case 0x83F3: // COMPRESSED_RGBA_S3TC_DXT5_EXT
                    return { format: 'bc3-rgba-unorm' as GPUTextureFormat, feature: 'texture-compression-bc', blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 };
                case 0x8E8C: // COMPRESSED_RGBA_BPTC_UNORM_EXT (BC7)
                    return { format: 'bc7-rgba-unorm' as GPUTextureFormat, feature: 'texture-compression-bc', blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 };
                case 0x8E8D: // COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT (BC7 sRGB)
                    return { format: 'bc7-rgba-unorm-srgb' as GPUTextureFormat, feature: 'texture-compression-bc', blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 };
                case 0x93B0: return { format: 'astc-4x4-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 };
                case 0x93B1: return { format: 'astc-5x4-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 5, blockHeight: 4, bytesPerBlock: 16 };
                case 0x93B2: return { format: 'astc-5x5-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 5, blockHeight: 5, bytesPerBlock: 16 };
                case 0x93B3: return { format: 'astc-6x5-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 6, blockHeight: 5, bytesPerBlock: 16 };
                case 0x93B4: return { format: 'astc-6x6-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 6, blockHeight: 6, bytesPerBlock: 16 };
                case 0x93B5: return { format: 'astc-8x5-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 8, blockHeight: 5, bytesPerBlock: 16 };
                case 0x93B6: return { format: 'astc-8x6-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 8, blockHeight: 6, bytesPerBlock: 16 };
                case 0x93B7: return { format: 'astc-8x8-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 8, blockHeight: 8, bytesPerBlock: 16 };
                case 0x93B8: return { format: 'astc-10x5-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 10, blockHeight: 5, bytesPerBlock: 16 };
                case 0x93B9: return { format: 'astc-10x6-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 10, blockHeight: 6, bytesPerBlock: 16 };
                case 0x93BA: return { format: 'astc-10x8-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 10, blockHeight: 8, bytesPerBlock: 16 };
                case 0x93BB: return { format: 'astc-10x10-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 10, blockHeight: 10, bytesPerBlock: 16 };
                case 0x93BC: return { format: 'astc-12x10-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 12, blockHeight: 10, bytesPerBlock: 16 };
                case 0x93BD: return { format: 'astc-12x12-unorm' as GPUTextureFormat, feature: 'texture-compression-astc', blockWidth: 12, blockHeight: 12, bytesPerBlock: 16 };
                default: return null;
            }
        }

        /**
         * 创建并上传 WebGPU 硬件压缩纹理（ASTC / ETC2 / ETC1）
         */
        private createCompressedTexture(data: Uint8Array, width: number, height: number, glInternalFormat: number): GPUTexture {
            if (!this.device || !data || width <= 0 || height <= 0) return this.defaultEmptyTexture;
            const info = this.mapGLCompressedFormatToWebGPU(glInternalFormat);
            if (!info || !this.device.features || !this.device.features.has(info.feature as any)) {
                return this.defaultEmptyTexture;
            }
            const blocksWide = Math.ceil(width / info.blockWidth);
            const blocksHigh = Math.ceil(height / info.blockHeight);
            const alignedWidth = blocksWide * info.blockWidth;
            const alignedHeight = blocksHigh * info.blockHeight;
            const bytesPerRow = blocksWide * info.bytesPerBlock;

            const texture = this.device.createTexture({
                size: { width: alignedWidth, height: alignedHeight },
                format: info.format,
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
            });
            texture[is_compressed_texture] = true;
            texture[UNPACK_PREMULTIPLY_ALPHA_WEBGL] = true;
            texture["_deviceEpoch"] = this.deviceEpoch;

            this.device.queue.writeTexture(
                { texture: texture },
                data,
                { offset: 0, bytesPerRow: bytesPerRow, rowsPerImage: blocksHigh },
                { width: alignedWidth, height: alignedHeight }
            );
            return texture;
        }

        public getGPUTexture(bitmapData: BitmapData): GPUTexture {
            if (!bitmapData) return null;

            if (bitmapData["gpuTexture"] && bitmapData["gpuTexture"]["_deviceEpoch"] !== this.deviceEpoch) {
                bitmapData["gpuTexture"] = null;
            }
            if (!bitmapData["gpuTexture"]) {
                if (bitmapData.format == "image" && !bitmapData.hasCompressed2d()) {
                    bitmapData["gpuTexture"] = this.createTexture(bitmapData);
                } else if (bitmapData.hasCompressed2d()) {
                    const compressedData = bitmapData.getCompressed2dTextureData();
                    bitmapData["gpuTexture"] = this.createCompressedTexture(
                        compressedData.byteArray,
                        compressedData.width,
                        compressedData.height,
                        compressedData.glInternalFormat
                    );
                    const etcAlphaMask = bitmapData.etcAlphaMask;
                    if (etcAlphaMask && bitmapData["gpuTexture"]) {
                        const maskTexture = this.getGPUTexture(etcAlphaMask);
                        if (maskTexture) {
                            bitmapData["gpuTexture"][etc_alpha_mask] = maskTexture;
                        }
                    }
                }
                if (bitmapData.$deleteSource && bitmapData["gpuTexture"]) {
                    if (bitmapData.source) {
                        if (typeof bitmapData.source.close === "function") {
                            bitmapData.source.close();
                        } else if (bitmapData.source.src) {
                            bitmapData.source.src = '';
                        }
                        bitmapData.source = null;
                    }
                    bitmapData.clearCompressedTextureData();
                }
                if (bitmapData["gpuTexture"]) {
                    bitmapData["gpuTexture"]["smoothing"] = true;
                }
            }
            return bitmapData["gpuTexture"];
        }

        public getTextureView(texture: GPUTexture): GPUTextureView {
            if (!texture) return this.defaultEmptyTextureView;
            let view = this.textureViewCache.get(texture);
            if (!view) {
                view = texture.createView();
                this.textureViewCache.set(texture, view);
            }
            return view;
        }

        public getWebGLTexture(bitmapData: BitmapData): GPUTexture {
            return this.getGPUTexture(bitmapData);
        }

         /**
          * 待销毁的纹理队列（延迟销毁以避免WebGPU错误）
          */
         private texturesToDestroy: GPUTexture[] = [];

         /**
          * 释放GPU纹理及其缓存的纹理视图
          * 使用延迟销毁机制：先标记为待销毁，在下一个合适的时机再实际销毁
          */
         public deleteGPUTexture(texture: GPUTexture): void {
             if (!texture) return;
             this.textureViewCache.delete(texture);
             this._textureBindGroupLinear.delete(texture);
             this._textureBindGroupNearest.delete(texture);
             const texId = texture["_gpuTexId"];
             if (texId && this._batchBindGroupCache.size > 0) {
                 const tokenA = ":" + texId + ",";
                 const tokenB = "," + texId + ",";
                 const tokenC = "," + texId;
                 this._batchBindGroupCache.forEach((_val, k) => {
                     if (k.indexOf(tokenA) !== -1 || k.indexOf(tokenB) !== -1 || k.slice(-tokenC.length) === tokenC) {
                         this._batchBindGroupCache.delete(k);
                     }
                 });
             }
             
             // 不立即销毁，改为延迟销毁
             // 在下一帧的初始化时批量销毁所有待销毁的纹理
             if (this.texturesToDestroy.indexOf(texture) === -1) {
                 this.texturesToDestroy.push(texture);
             }
         }

         /**
          * 处理待销毁的纹理（应该在每帧开始或命令flush之后调用）
          */
         private flushDestroyTextures(): void {
             for (let i = 0; i < this.texturesToDestroy.length; i++) {
                 const texture = this.texturesToDestroy[i];
                 try {
                     texture.destroy();
                 } catch (e) {
                     // 纹理可能仍在使用中，忽略错误
                 }
             }
             this.texturesToDestroy.length = 0;
             for (let i = 0; i < this.tempBuffersToDestroy.length; i++) {
                 try {
                     this.tempBuffersToDestroy[i].destroy();
                 } catch (e) {
                 }
             }
             this.tempBuffersToDestroy.length = 0;
         }

         /**
          * 延迟回收离屏RenderBuffer，待本帧GPU命令提交后再放回对象池
          */
         public deferReleaseBuffer(buffer: WebGPURenderBuffer): void {
             if (buffer && this.pendingReleaseBuffers.indexOf(buffer) === -1) {
                 this.pendingReleaseBuffers.push(buffer);
             }
         }

         private flushReleaseBuffers(): void {
             for (let i = 0; i < this.pendingReleaseBuffers.length; i++) {
                 WebGPURenderBuffer.release(this.pendingReleaseBuffers[i]);
             }
             this.pendingReleaseBuffers.length = 0;
         }

        // ===================== 核心绘制执行 =====================

        /**
         * 判断当前activated buffer是否需要stencil（有stencilHandleCount>0）
         */
        private get useStencil(): boolean {
            return this.activatedBuffer && this.activatedBuffer.stencilHandleCount > 0;
        }

        /**
         * 获取当前buffer的rootRenderTarget（用于获取depth-stencil）
         */
        private getCurrentRenderTarget(): WebGPURenderTarget {
            if (this.activatedBuffer) {
                return this.activatedBuffer.rootRenderTarget;
            }
            return null;
        }

        /**
         * 开始一个新的render pass
         * 仅在attachDepthStencil为true时按需创建并附加depth24plus-stencil8，避免无遮罩渲染目标的显存与带宽开销
         */
         private beginRenderPass(commandEncoder: GPUCommandEncoder, colorView: GPUTextureView,
             loadOp: GPULoadOp, attachDepthStencil: boolean = false, clearStencil: boolean = false): GPURenderPassEncoder {
             let depthStencilAttachment: GPURenderPassDepthStencilAttachment = undefined;
             if (attachDepthStencil) {
                 let renderTarget = this.getCurrentRenderTarget();
                 if (renderTarget) {
                     renderTarget.enabledStencil();
                     let dsView = renderTarget.getDepthStencilTextureView();
                     if (dsView) {
                         depthStencilAttachment = {
                             view: dsView,
                             depthLoadOp: 'load',
                             depthStoreOp: 'store',
                             stencilLoadOp: clearStencil ? 'clear' : 'load',
                             stencilStoreOp: 'store',
                             stencilClearValue: 0,
                         };
                     }
                 }
             }

             const renderPassDescriptor: GPURenderPassDescriptor = {
                 colorAttachments: [{
                     view: colorView,
                     loadOp: loadOp,
                     storeOp: 'store' as const,
                     clearValue: { r: 0, g: 0, b: 0, a: 0 }, // 黑色不透明，方便调试
                     // clearValue: { r: 1, g: 1, b: 1, a: 1 }, // 白色不透明，方便调试
                 }],
             };
             if (depthStencilAttachment) {
                 renderPassDescriptor.depthStencilAttachment = depthStencilAttachment;
             }

             const pass = commandEncoder.beginRenderPass(renderPassDescriptor);
             
             pass.setVertexBuffer(0, this.vertexGPUBuffer);
             pass.setIndexBuffer(this.indexGPUBuffer, 'uint16');
             return pass;
         }

         public $drawWebGPU(): void {
             if (this.drawCmdManager.drawDataLen == 0 || this.contextLost || !this._initialized) {
                 return;
             }
             
             // 在绘制前先销毁待销毁的纹理并重置滤镜uniform槽位
             this.flushDestroyTextures();
             this.filterUniformSlot = 0;

            // 确保第一个命令是 ACT_BUFFER
            if (this.drawCmdManager.drawDataLen > 0) {
                let firstData = this.drawCmdManager.drawData[0];
                if (firstData.type !== GPU_DRAWABLE_TYPE.ACT_BUFFER) {
                    // 在最前面插入 ACT_BUFFER
                    let newData: any = {};
                    newData.type = GPU_DRAWABLE_TYPE.ACT_BUFFER;
                    newData.buffer = this.activatedBuffer || this.currentBuffer;
                    let bufferWidth = newData.buffer.rootRenderTarget.width;
                    let bufferHeight = newData.buffer.rootRenderTarget.height;
                    newData.width = bufferWidth;
                    newData.height = bufferHeight;
                    
                    // 向后移动所有元素
                    for (let i = this.drawCmdManager.drawDataLen; i > 0; i--) {
                        this.drawCmdManager.drawData[i] = this.drawCmdManager.drawData[i - 1];
                    }
                    this.drawCmdManager.drawData[0] = newData;
                    this.drawCmdManager.drawDataLen++;
                }
            }

            const vertices = this.vao.getVertices();
            if (vertices.byteLength > 0) {
                // WebGPU 规定 writeBuffer 长度必须是 4 的倍数
                let vWriteLen = (vertices.byteLength + 3) & ~3;
                vWriteLen = Math.min(vWriteLen, vertices.buffer.byteLength - vertices.byteOffset);
                this.device.queue.writeBuffer(this.vertexGPUBuffer, 0, vertices.buffer, vertices.byteOffset, vWriteLen);
            }

            if (this.vao.isMesh()) {
                const meshIndices = this.vao.getMeshIndices();
                if (meshIndices.byteLength > 0) {
                    let iWriteLen = (meshIndices.byteLength + 3) & ~3;
                    iWriteLen = Math.min(iWriteLen, meshIndices.buffer.byteLength - meshIndices.byteOffset);
                    this.device.queue.writeBuffer(this.indexGPUBuffer, 0, meshIndices.buffer, meshIndices.byteOffset, iWriteLen);
                }
            } else {
                const indices = this.vao.getIndices();
                if (indices.byteLength > 0) {
                    let iWriteLen = (indices.byteLength + 3) & ~3;
                    iWriteLen = Math.min(iWriteLen, indices.buffer.byteLength - indices.byteOffset);
                    this.device.queue.writeBuffer(this.indexGPUBuffer, 0, indices.buffer, indices.byteOffset, iWriteLen);
                }
            }

             let length = this.drawCmdManager.drawDataLen;
             let offset = 0;

             // 使用单一commandEncoder记录全部RenderPass，帧末一次性queue.submit()
             let commandEncoder: GPUCommandEncoder = this.device.createCommandEncoder();
             let renderPassEncoder: GPURenderPassEncoder = null;
             let currentTargetView: GPUTextureView = null;
             // 缓存本帧的canvas纹理视图，避免重复创建
             let canvasTextureView: GPUTextureView = null;
             // 跨帧复用的primitive bind group
             let primitiveBindGroup: GPUBindGroup = this.getPrimitiveBindGroup();
             // 本次flush内按(projectionX, projectionY)去重分配256字节动态偏移槽位
             let projectionOffsets: { [key: string]: number } = {};
             let projectionSlotCount: number = 0;
             let currentProjectionOffset: number = 0;
             // 跟踪当前RenderPass是否附加了depthStencil，以选择匹配的Pipeline
             let currentRenderPassHasDepthStencil: boolean = false;

             const allocateProjectionOffset = (projX: number, projY: number): number => {
                 let key = projX + "_" + projY;
                 let slotOffset = projectionOffsets[key];
                 if (slotOffset === undefined) {
                     if (projectionSlotCount >= WebGPURenderContext.PROJECTION_UNIFORM_MAX_SLOTS) {
                         if (renderPassEncoder) {
                             renderPassEncoder.end();
                             renderPassEncoder = null;
                         }
                         this.device.queue.submit([commandEncoder.finish()]);
                         commandEncoder = this.device.createCommandEncoder();
                         projectionOffsets = {};
                         projectionSlotCount = 0;
                     }
                     slotOffset = projectionSlotCount * WebGPURenderContext.PROJECTION_UNIFORM_STRIDE;
                     projectionOffsets[key] = slotOffset;
                     projectionSlotCount++;
                     this._projectionScratch[0] = projX;
                     this._projectionScratch[1] = projY;
                     this.device.queue.writeBuffer(this.uniformBuffer, slotOffset, this._projectionScratch);
                 }
                 return slotOffset;
             };

            
            for (let i = 0; i < length; i++) {
                let data = this.drawCmdManager.drawData[i];
                

                switch (data.type) {
                    case GPU_DRAWABLE_TYPE.ACT_BUFFER: {
                         let bufferWidth: number;
                         let bufferHeight: number;
                         let needStencil: boolean = data.buffer.stencilHandleCount > 0;

                         if (data.buffer.root) {
                             let canvasTexture = this.canvasContext.getCurrentTexture();
                             bufferWidth = canvasTexture.width;
                             bufferHeight = canvasTexture.height;
                             
                             // 对于根缓冲区，必须确保它的 rootRenderTarget 尺寸与真实的 Canvas 纹理尺寸强同步
                             if (data.buffer.rootRenderTarget.width !== bufferWidth || 
                                 data.buffer.rootRenderTarget.height !== bufferHeight) {
                                 data.buffer.rootRenderTarget.width = bufferWidth;
                                 data.buffer.rootRenderTarget.height = bufferHeight;
                                 if (typeof data.buffer.rootRenderTarget.resize === 'function') {
                                     data.buffer.rootRenderTarget.resize(bufferWidth, bufferHeight);
                                 }
                             }
                             if (needStencil) {
                                 data.buffer.rootRenderTarget.ensureDepthStencilSize();
                             }
                         } else {
                             if (needStencil) {
                                 data.buffer.rootRenderTarget.ensureDepthStencilSize();
                             }
                             bufferWidth = data.buffer.rootRenderTarget.width;
                             bufferHeight = data.buffer.rootRenderTarget.height;
                         }

                         // 结束前一个render pass（不submit，所有RenderPass复用同一commandEncoder）
                         if (renderPassEncoder) {
                             renderPassEncoder.end();
                             renderPassEncoder = null;
                         }
                         this.activatedBuffer = data.buffer;

                         let targetView: GPUTextureView;
                         if (data.buffer.root) {
                             // 使用缓存的canvas纹理视图，每帧只创建一次
                             if (!canvasTextureView) {
                                 canvasTextureView = this.canvasContext.getCurrentTexture().createView();
                             }
                             targetView = canvasTextureView;
                         } else {
                             data.buffer.rootRenderTarget.activate();
                             targetView = data.buffer.rootRenderTarget.getTextureView();
                         }
                         currentTargetView = targetView;

                         this.onResize(bufferWidth, bufferHeight);
                         currentProjectionOffset = allocateProjectionOffset(this.projectionX, this.projectionY);
                         this._dynamicOffsetScratch[0] = currentProjectionOffset;

                         renderPassEncoder = this.beginRenderPass(commandEncoder, currentTargetView, 'load', needStencil, false);
                         currentRenderPassHasDepthStencil = needStencil;

                         data.buffer.restoreStencil();
                         data.buffer.restoreScissor();
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.TEXTURE: {
                        let indexCount = data.count * 3;
                        if (!renderPassEncoder || !data.texture) {
                            offset += indexCount;
                            break;
                        }

                        let filter = data.filter;
                        let stencil = currentRenderPassHasDepthStencil;
                        this._dynamicOffsetScratch[0] = currentProjectionOffset;

                        if (!filter && data.textureCount > 1 && data.textures) {
                            // 8纹理合批管线（复用LRU缓存的GPUBindGroup）
                            let pipeline = this.getTextureBatchPipeline(this.currentBlendMode, stencil);
                            renderPassEncoder.setPipeline(pipeline);

                            let batchBindGroup = this.getBatchBindGroup(data.textures, data.textureCount, data.smoothing !== false);
                            renderPassEncoder.setBindGroup(0, batchBindGroup, this._dynamicOffsetScratch);

                            if (stencil) {
                                renderPassEncoder.setStencilReference(this.activatedBuffer.stencilHandleCount);
                            }
                        } else {
                            if (data.texture["_deviceEpoch"] !== undefined && data.texture["_deviceEpoch"] !== this.deviceEpoch) {
                                offset += indexCount;
                                break;
                            }
                            const alphaMaskTex: GPUTexture = data.texture[etc_alpha_mask];
                            const isEtcAlpha = !!(alphaMaskTex && (alphaMaskTex["_deviceEpoch"] === undefined || alphaMaskTex["_deviceEpoch"] === this.deviceEpoch));

                            if (isEtcAlpha) {
                                const sampler = data.smoothing === false ? this.samplerCache['nearest'] : this.samplerCache['linear'];
                                const etcBindGroup = this.device.createBindGroup({
                                    layout: this.bindGroupLayoutCache['texture_etc_alpha'],
                                    entries: [
                                        { binding: 0, resource: { buffer: this.uniformBuffer, offset: 0, size: 16 } },
                                        { binding: 1, resource: sampler },
                                        { binding: 2, resource: this.getTextureView(data.texture) },
                                        { binding: 3, resource: sampler },
                                        { binding: 4, resource: this.getTextureView(alphaMaskTex) },
                                    ]
                                });
                                if (filter && filter.type === "colorTransform") {
                                    const pipeKey = stencil ? 'filter_colorTransform_etc_alpha_stencil' : 'filter_colorTransform_etc_alpha';
                                    renderPassEncoder.setPipeline(this.pipelineCache[pipeKey]);
                                    renderPassEncoder.setBindGroup(0, etcBindGroup, this._dynamicOffsetScratch);
                                    const filterBindGroup = this.createFilterBindGroup(filter, data.textureWidth || 1, data.textureHeight || 1);
                                    if (filterBindGroup) {
                                        renderPassEncoder.setBindGroup(1, filterBindGroup);
                                    }
                                } else {
                                    const pipeKey = stencil ? 'texture_etc_alpha_source-over_stencil' : 'texture_etc_alpha_source-over';
                                    renderPassEncoder.setPipeline(this.pipelineCache[pipeKey]);
                                    renderPassEncoder.setBindGroup(0, etcBindGroup, this._dynamicOffsetScratch);
                                }
                                if (stencil) {
                                    renderPassEncoder.setStencilReference(this.activatedBuffer.stencilHandleCount);
                                }
                            } else {
                                let textureBindGroup = this.getTextureBindGroup(data.texture, data.smoothing !== false);

                                if (filter && (filter.type === "colorTransform" || filter.type === "blurX" ||
                                    filter.type === "blurY" || filter.type === "glow" ||
                                    (filter.type === "custom" && this.getCustomWGSLFragment(filter)))) {
                                    // 使用filter-specific pipeline（支持内置滤镜及CustomFilter WGSL）
                                    let pipeline = this.getFilterPipeline(filter, stencil, this.currentBlendMode);
                                    if (!pipeline) {
                                        console.warn('getFilterPipeline returned null for filter type:', filter.type, 'stencil:', stencil);
                                        offset += indexCount;
                                        break;
                                    }
                                    renderPassEncoder.setPipeline(pipeline);
                                    renderPassEncoder.setBindGroup(0, textureBindGroup, this._dynamicOffsetScratch);

                                    // group(1): filter uniform bind group
                                    let filterBindGroup = this.createFilterBindGroup(filter, data.textureWidth || 1, data.textureHeight || 1);
                                    if (filterBindGroup) {
                                        renderPassEncoder.setBindGroup(1, filterBindGroup);
                                    }

                                    if (stencil) {
                                        renderPassEncoder.setStencilReference(this.activatedBuffer.stencilHandleCount);
                                    }
                                } else {
                                    // 标准单纹理管线（复用跨帧BindGroup缓存）
                                    let pipeline = this.getTexturePipeline(this.currentBlendMode, stencil);
                                    renderPassEncoder.setPipeline(pipeline);
                                    renderPassEncoder.setBindGroup(0, textureBindGroup, this._dynamicOffsetScratch);

                                    if (stencil) {
                                        renderPassEncoder.setStencilReference(this.activatedBuffer.stencilHandleCount);
                                    }
                                }
                            }
                        }

                        renderPassEncoder.drawIndexed(indexCount, 1, offset);
                        offset += indexCount;

                        if (this.activatedBuffer && this.activatedBuffer.$computeDrawCall) {
                            this.activatedBuffer.$drawCalls++;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.RECT: {
                        let indexCount = data.count * 3;
                        if (!renderPassEncoder) {
                            offset += indexCount;
                            break;
                        }

                        let stencil = currentRenderPassHasDepthStencil;
                        let pipeline = this.getPrimitivePipeline(this.currentBlendMode, stencil);
                        renderPassEncoder.setPipeline(pipeline);

                        this._dynamicOffsetScratch[0] = currentProjectionOffset;
                        renderPassEncoder.setBindGroup(0, primitiveBindGroup, this._dynamicOffsetScratch);

                        if (stencil) {
                            renderPassEncoder.setStencilReference(this.activatedBuffer.stencilHandleCount);
                        }

                        renderPassEncoder.drawIndexed(indexCount, 1, offset);
                        offset += indexCount;

                        if (this.activatedBuffer && this.activatedBuffer.$computeDrawCall) {
                            this.activatedBuffer.$drawCalls++;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.PUSH_MASK: {
                        if (!renderPassEncoder || !this.activatedBuffer) {
                            offset += data.count * 3;
                            break;
                        }

                        let buffer = this.activatedBuffer;
                        let renderTarget = buffer.rootRenderTarget;

                        if (!currentRenderPassHasDepthStencil || buffer.stencilHandleCount == 0) {
                            // 首次push mask或当前pass未附加stencil：按需启用depth-stencil并在同一commandEncoder上切换pass
                            renderTarget.enabledStencil();
                            renderTarget.ensureDepthStencilSize();
                            renderPassEncoder.end();
                            renderPassEncoder = this.beginRenderPass(commandEncoder, currentTargetView, 'load', true, buffer.stencilHandleCount == 0);
                            currentRenderPassHasDepthStencil = true;
                        }

                        let level = buffer.stencilHandleCount;
                        buffer.stencilHandleCount++;

                        // 画mask几何：stencil INCR，不写颜色
                        let pushPipeline = this.pipelineCache['stencil_push'];
                        renderPassEncoder.setPipeline(pushPipeline);
                        renderPassEncoder.setStencilReference(level);

                        this._dynamicOffsetScratch[0] = currentProjectionOffset;
                        renderPassEncoder.setBindGroup(0, primitiveBindGroup, this._dynamicOffsetScratch);

                        let indexCount = data.count * 3;
                        renderPassEncoder.drawIndexed(indexCount, 1, offset);
                        offset += indexCount;
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.POP_MASK: {
                        if (!renderPassEncoder || !this.activatedBuffer) {
                            offset += data.count * 3;
                            break;
                        }

                        let buffer = this.activatedBuffer;
                        buffer.stencilHandleCount--;

                        if (buffer.stencilHandleCount == 0) {
                            // 所有mask已弹出：切回无depth-stencil的轻量render pass（同一commandEncoder，无需submit）
                            let indexCount = data.count * 3;
                            offset += indexCount;

                            renderPassEncoder.end();
                            renderPassEncoder = this.beginRenderPass(commandEncoder, currentTargetView, 'load', false, false);
                            currentRenderPassHasDepthStencil = false;
                        } else {
                            let level = buffer.stencilHandleCount;

                            // 画mask几何：stencil DECR，不写颜色
                            let popPipeline = this.pipelineCache['stencil_pop'];
                            renderPassEncoder.setPipeline(popPipeline);
                            renderPassEncoder.setStencilReference(level + 1);

                            this._dynamicOffsetScratch[0] = currentProjectionOffset;
                            renderPassEncoder.setBindGroup(0, primitiveBindGroup, this._dynamicOffsetScratch);

                            let indexCount = data.count * 3;
                            renderPassEncoder.drawIndexed(indexCount, 1, offset);
                            offset += indexCount;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.BLEND: {
                        this.currentBlendMode = data.value;
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.RESIZE_TARGET: {
                        data.buffer.rootRenderTarget.resize(data.width, data.height);
                        this.onResize(data.width, data.height);
                        currentProjectionOffset = allocateProjectionOffset(this.projectionX, this.projectionY);
                        this._dynamicOffsetScratch[0] = currentProjectionOffset;
                        
                        // 防止修改当前正在执行的 RenderTarget 导致后续指令产生 CommandBuffer Invalid 错误
                        if (this.activatedBuffer === data.buffer && renderPassEncoder) {
                            renderPassEncoder.end();
                            let needStencil = data.buffer.stencilHandleCount > 0;
                            if (needStencil) {
                                data.buffer.rootRenderTarget.ensureDepthStencilSize();
                            }
                            if (data.buffer.root) {
                                canvasTextureView = this.canvasContext.getCurrentTexture().createView();
                                currentTargetView = canvasTextureView;
                            } else {
                                currentTargetView = data.buffer.rootRenderTarget.getTextureView();
                            }
                            renderPassEncoder = this.beginRenderPass(commandEncoder, currentTargetView, 'load', needStencil, false);
                            currentRenderPassHasDepthStencil = needStencil;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.CLEAR_COLOR: {
                        if (this.activatedBuffer && currentTargetView) {
                            if (renderPassEncoder) {
                                renderPassEncoder.end();
                            }
                            let needStencil = this.activatedBuffer.stencilHandleCount > 0;
                            if (needStencil) {
                                this.activatedBuffer.rootRenderTarget.ensureDepthStencilSize();
                            }
                            renderPassEncoder = this.beginRenderPass(commandEncoder, currentTargetView, 'clear', needStencil, needStencil);
                            currentRenderPassHasDepthStencil = needStencil;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.ENABLE_SCISSOR: {
                        if (renderPassEncoder && this.activatedBuffer) {
                            let renderTargetWidth = this.activatedBuffer.rootRenderTarget.width;
                            let renderTargetHeight = this.activatedBuffer.rootRenderTarget.height;
                            
                            let x = Math.floor(data.x);
                            let y = Math.floor(data.y);
                            let w = Math.ceil(data.width);
                            let h = Math.ceil(data.height);
                            
                            let r = x + w;
                            let b = y + h;

                            // 与渲染目标做交集
                            x = Math.max(0, x);
                            y = Math.max(0, y);
                            r = Math.min(renderTargetWidth, r);
                            b = Math.min(renderTargetHeight, b);

                            w = r - x;
                            h = b - y;

                            if (w <= 0 || h <= 0) {
                                // 元素完全不在屏幕内，强制设置1x1的裁剪使得元素不被显示出来
                                x = 0; y = 0; w = 1; h = 1;
                            }
                            
                            renderPassEncoder.setScissorRect(x, y, w, h);
                        }
                        if (this.activatedBuffer) {
                            this.activatedBuffer.$hasScissor = true;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.DISABLE_SCISSOR: {
                        if (renderPassEncoder && this.activatedBuffer) {
                            renderPassEncoder.setScissorRect(0, 0,
                                this.activatedBuffer.rootRenderTarget.width,
                                this.activatedBuffer.rootRenderTarget.height);
                        }
                        if (this.activatedBuffer) {
                            this.activatedBuffer.$hasScissor = false;
                        }
                        break;
                    }
                    case GPU_DRAWABLE_TYPE.SMOOTHING: {
                        break;
                    }
                }
            }

            if (renderPassEncoder) {
                renderPassEncoder.end();
            }
            
            this.device.queue.submit([commandEncoder.finish()]);

            this.drawCmdManager.clear();
            this.vao.clear();
            this.flushReleaseBuffers();
        }

        // ===================== 滤镜支持 =====================

        public drawTargetWidthFilters(filters: Filter[], input: WebGPURenderBuffer): void {
            let originInput = input,
                filtersLen: number = filters.length,
                output: WebGPURenderBuffer;

            if (filtersLen > 1) {
                for (let i = 0; i < filtersLen - 1; i++) {
                    let filter = filters[i];
                    let width: number = input.rootRenderTarget.width;
                    let height: number = input.rootRenderTarget.height;
                    output = WebGPURenderBuffer.create(width, height);
                    const scale = Math.max(egret.sys.DisplayList.$canvasScaleFactor, 2);
                    output.setTransform(scale, 0, 0, scale, 0, 0);
                    output.globalAlpha = 1;
                    this.drawToRenderTarget(filter, input, output);
                    if (input != originInput) {
                        this.deferReleaseBuffer(input);
                    }
                    input = output;
                }
            }

            let filter = filters[filtersLen - 1];
            this.drawToRenderTarget(filter, input, this.currentBuffer);

            if (input != originInput) {
                this.deferReleaseBuffer(input);
            }
        }

        private drawToRenderTarget(filter: Filter, input: WebGPURenderBuffer, output: WebGPURenderBuffer): void {
            if (this.contextLost) {
                return;
            }

            if (this.vao.reachMaxSize()) {
                this.$drawWebGPU();
            }

            this.pushBuffer(output);

            let originInput = input,
                temp: WebGPURenderBuffer,
                width: number = input.rootRenderTarget.width,
                height: number = input.rootRenderTarget.height;

            if (filter.type == "blur") {
                let blurXFilter = (<BlurFilter>filter).blurXFilter;
                let blurYFilter = (<BlurFilter>filter).blurYFilter;

                if (blurXFilter.blurX != 0 && blurYFilter.blurY != 0) {
                    temp = WebGPURenderBuffer.create(width, height);
                    const scale = Math.max(egret.sys.DisplayList.$canvasScaleFactor, 2);
                    temp.setTransform(1, 0, 0, 1, 0, 0);
                    temp.transform(scale, 0, 0, scale, 0, 0);
                    temp.globalAlpha = 1;
                    this.drawToRenderTarget((<BlurFilter>filter).blurXFilter, input, temp);
                    if (input != originInput) {
                        this.deferReleaseBuffer(input);
                    }
                    input = temp;
                    filter = blurYFilter;
                } else {
                    filter = blurXFilter.blurX === 0 ? blurYFilter : blurXFilter;
                }
            }

            input.rootRenderTarget.activate();
            output.saveTransform();
            const scale = Math.max(egret.sys.DisplayList.$canvasScaleFactor, 2);
            output.transform(1 / scale, 0, 0, 1 / scale, 0, 0);
            output.currentTexture = input.rootRenderTarget.texture as any;
            this.vao.cacheArrays(output, 0, 0, width, height, 0, 0, width, height, width, height);
            output.restoreTransform();
            this.drawCmdManager.pushDrawTexture(input.rootRenderTarget.texture, 2, filter, width, height);

            if (input != originInput) {
                this.deferReleaseBuffer(input);
            }

            this.popBuffer();
        }

        // ===================== $beforeRender =====================

        public $beforeRender(): void {
            this.currentBlendMode = "source-over";
        }

        // ===================== 静态初始化 =====================

        public static initBlendMode(): void {
            WebGPURenderContext.blendModesForGPU = {};

            WebGPURenderContext.blendModesForGPU["source-over"] = {
                color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
            };
            WebGPURenderContext.blendModesForGPU["lighter"] = {
                color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
                alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }
            };
            WebGPURenderContext.blendModesForGPU["lighter-in"] = {
                color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                alpha: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }
            };
            WebGPURenderContext.blendModesForGPU["destination-out"] = {
                color: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                alpha: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha', operation: 'add' }
            };
            WebGPURenderContext.blendModesForGPU["destination-in"] = {
                color: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' },
                alpha: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' }
            };
        }
    }

    WebGPURenderContext.initBlendMode();
}
