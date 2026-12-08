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

    export interface DynamicAtlasEntry {
        texture: any;
        x: number;
        y: number;
        width: number;
        height: number;
        allocWidth?: number;
        allocHeight?: number;
        pageWidth: number;
        pageHeight: number;
        epoch: number;
        backend: "webgl" | "webgpu";
    }

    interface DynamicAtlasPage {
        texture: any;
        width: number;
        height: number;
        cursorX: number;
        cursorY: number;
        rowHeight: number;
        spriteCount: number;
    }

    /**
     * @private
     * 运行时动态合图管理器（同时支持 WebGL/WebGL2 与 WebGPU）
     * 将符合条件的零散小图直接子区域上传到共享大纹理中，配合多纹理合批进一步降低 DrawCall。
     */
    export class DynamicAtlasManager {
        /** 是否启用动态合图（默认开启） */
        public static enabled: boolean = true;
        /** 允许合入动态图集的单图最大边长（像素） */
        public static maxFrameSize: number = 256;
        /** 单页动态图集尺寸（会自动钳制到设备 MAX_TEXTURE_SIZE） */
        public static pageSize: number = 2048;
        /** 最大动态图集页数（超出后自动回退为独立纹理） */
        public static maxAtlasCount: number = 4;
        /** 图元间距（像素），防止双线性采样边缘渗色 */
        public static padding: number = 2;

        private static _glPages: DynamicAtlasPage[] = [];
        private static _glEpoch: number = -1;
        private static _gpuPages: DynamicAtlasPage[] = [];
        private static _gpuEpoch: number = -1;

        /**
         * 判断一个 BitmapData 是否适合合入动态图集
         * 仅合入静态加载完成的图片（HTMLImageElement / ImageBitmap），跳过 Canvas/RenderTarget/压缩纹理/大图
         */
        private static isEligible(image: BitmapData, imageSourceWidth: number, imageSourceHeight: number): boolean {
            if (!this.enabled || !image) return false;
            if (image["$noDynamicAtlas"]) return false;
            if (image.format !== "image" || image.hasCompressed2d()) return false;
            if (image["texture"] || (image.source && image.source["texture"])) return false;
            if (image.webGLTexture || image["gpuTexture"]) return false;

            const w = image.width;
            const h = image.height;
            if (w <= 0 || h <= 0 || w > this.maxFrameSize || h > this.maxFrameSize) return false;
            if (imageSourceWidth !== w || imageSourceHeight !== h) return false;

            const src = image.source;
            if (!src) return false;
            // 跳过可能动态重绘的 HTMLCanvasElement / HTMLVideoElement
            if (typeof HTMLCanvasElement !== "undefined" && src instanceof HTMLCanvasElement) return false;
            if (typeof HTMLVideoElement !== "undefined" && src instanceof HTMLVideoElement) return false;
            if (typeof HTMLImageElement !== "undefined" && src instanceof HTMLImageElement) {
                if (!src.complete || src.naturalWidth <= 0 || src.naturalHeight <= 0) return false;
            }
            return true;
        }

        private static allocateSlot(pages: DynamicAtlasPage[], w: number, h: number, createPage: () => DynamicAtlasPage): { page: DynamicAtlasPage, x: number, y: number } {
            const pad = this.padding;
            const allocW = w + pad;
            const allocH = h + pad;

            for (let i = 0; i < pages.length; i++) {
                const page = pages[i];
                if (page.cursorX + allocW <= page.width && page.cursorY + allocH <= page.height) {
                    const x = page.cursorX;
                    const y = page.cursorY;
                    page.cursorX += allocW;
                    if (allocH > page.rowHeight) {
                        page.rowHeight = allocH;
                    }
                    page.spriteCount++;
                    return { page, x, y };
                }
                // 尝试换行
                const nextY = page.cursorY + page.rowHeight;
                if (allocW <= page.width && nextY + allocH <= page.height) {
                    page.cursorX = allocW;
                    page.cursorY = nextY;
                    page.rowHeight = allocH;
                    page.spriteCount++;
                    return { page, x: 0, y: nextY };
                }
            }

            if (pages.length >= this.maxAtlasCount) {
                return null;
            }

            const newPage = createPage();
            if (!newPage) return null;
            pages.push(newPage);
            if (allocW > newPage.width || allocH > newPage.height) {
                return null;
            }
            newPage.cursorX = allocW;
            newPage.cursorY = 0;
            newPage.rowHeight = allocH;
            newPage.spriteCount = 1;
            return { page: newPage, x: 0, y: 0 };
        }

        private static releaseSourceIfNeeded(image: BitmapData): void {
            if (image.$deleteSource && image.source) {
                if (typeof image.source.close === "function") {
                    image.source.close();
                } else if (image.source.src) {
                    image.source.src = "";
                }
                image.source = null;
            }
        }

        /**
         * WebGL / WebGL2：获取或合入动态图集条目
         */
        public static getOrInsertWebGL(ctx: WebGLRenderContext, image: BitmapData, imageSourceWidth: number, imageSourceHeight: number): DynamicAtlasEntry {
            if (!this.enabled || !image || !ctx || !ctx.context) return null;

            const epoch = ctx.glID;
            if (this._glEpoch !== epoch) {
                this._glPages.length = 0;
                this._glEpoch = epoch;
            }

            const cached: DynamicAtlasEntry = image["$dynamicAtlasEntry"];
            if (cached) {
                if (cached.backend === "webgl" && cached.epoch === epoch) {
                    return cached;
                }
                image["$dynamicAtlasEntry"] = null;
            }

            if (!this.isEligible(image, imageSourceWidth, imageSourceHeight)) {
                return null;
            }

            const gl: any = ctx.context;
            const size = Math.min(this.pageSize, ctx.$maxTextureSize || 2048);

            const slot = this.allocateSlot(this._glPages, image.width, image.height, () => {
                const tex = gl.createTexture();
                if (!tex) return null;
                tex[glContext] = gl;
                tex[UNPACK_PREMULTIPLY_ALPHA_WEBGL] = true;
                tex["smoothing"] = true;
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                return {
                    texture: tex,
                    width: size,
                    height: size,
                    cursorX: 0,
                    cursorY: 0,
                    rowHeight: 0,
                    spriteCount: 0
                };
            });

            if (!slot) return null;

            gl.bindTexture(gl.TEXTURE_2D, slot.page.texture);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, slot.x, slot.y, gl.RGBA, gl.UNSIGNED_BYTE, image.source);

            const entry: DynamicAtlasEntry = {
                texture: slot.page.texture,
                x: slot.x,
                y: slot.y,
                width: image.width,
                height: image.height,
                pageWidth: slot.page.width,
                pageHeight: slot.page.height,
                epoch: epoch,
                backend: "webgl"
            };
            image["$dynamicAtlasEntry"] = entry;
            this.releaseSourceIfNeeded(image);
            return entry;
        }

        /**
         * WebGPU：获取或合入动态图集条目
         */
        public static getOrInsertWebGPU(ctx: WebGPURenderContext, image: BitmapData, imageSourceWidth: number, imageSourceHeight: number): DynamicAtlasEntry {
            if (!this.enabled || !image || !ctx || !ctx.device) return null;

            const epoch = ctx.deviceEpoch;
            if (this._gpuEpoch !== epoch) {
                this._gpuPages.length = 0;
                this._gpuEpoch = epoch;
            }

            const cached: DynamicAtlasEntry = image["$dynamicAtlasEntry"];
            if (cached) {
                if (cached.backend === "webgpu" && cached.epoch === epoch) {
                    return cached;
                }
                image["$dynamicAtlasEntry"] = null;
            }

            if (!this.isEligible(image, imageSourceWidth, imageSourceHeight)) {
                return null;
            }

            const device = ctx.device;
            const size = Math.min(this.pageSize, ctx.$maxTextureSize || 2048);

            const slot = this.allocateSlot(this._gpuPages, image.width, image.height, () => {
                const tex = device.createTexture({
                    size: { width: size, height: size },
                    format: ctx.preferredFormat,
                    usage: GPUTextureUsage.TEXTURE_BINDING |
                        GPUTextureUsage.COPY_DST |
                        GPUTextureUsage.RENDER_ATTACHMENT,
                });
                tex[UNPACK_PREMULTIPLY_ALPHA_WEBGL] = true;
                tex["_deviceEpoch"] = epoch;
                tex["smoothing"] = true;
                return {
                    texture: tex,
                    width: size,
                    height: size,
                    cursorX: 0,
                    cursorY: 0,
                    rowHeight: 0,
                    spriteCount: 0
                };
            });

            if (!slot) return null;

            device.queue.copyExternalImageToTexture(
                { source: image.source as any },
                { texture: slot.page.texture, origin: { x: slot.x, y: slot.y }, premultipliedAlpha: true },
                { width: image.width, height: image.height }
            );

            const entry: DynamicAtlasEntry = {
                texture: slot.page.texture,
                x: slot.x,
                y: slot.y,
                width: image.width,
                height: image.height,
                pageWidth: slot.page.width,
                pageHeight: slot.page.height,
                epoch: epoch,
                backend: "webgpu"
            };
            image["$dynamicAtlasEntry"] = entry;
            this.releaseSourceIfNeeded(image);
            return entry;
        }

        /**
         * WebGL / WebGL2：将小尺寸文本 Canvas 合入动态图集（同尺寸或缩小支持原位覆盖更新，超限时返回 null 回退独立纹理）
         */
        public static insertOrUpdateTextWebGL(ctx: WebGLRenderContext, surface: HTMLCanvasElement, existingEntry: DynamicAtlasEntry, contentWidth: number, contentHeight: number): DynamicAtlasEntry {
            if (!this.enabled || !ctx || !ctx.context || !surface) return null;
            if (contentWidth <= 0 || contentHeight <= 0 || surface.width <= 0 || surface.height <= 0) return null;
            if (surface.width > this.maxFrameSize || surface.height > this.maxFrameSize) return null;

            const epoch = ctx.glID;
            if (this._glEpoch !== epoch) {
                this._glPages.length = 0;
                this._glEpoch = epoch;
            }

            const gl: any = ctx.context;
            if (existingEntry && existingEntry.backend === "webgl" && existingEntry.epoch === epoch) {
                const allocW = existingEntry.allocWidth || existingEntry.width;
                const allocH = existingEntry.allocHeight || existingEntry.height;
                if (surface.width <= allocW && surface.height <= allocH) {
                    gl.bindTexture(gl.TEXTURE_2D, existingEntry.texture);
                    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, existingEntry.x, existingEntry.y, gl.RGBA, gl.UNSIGNED_BYTE, surface);
                    existingEntry.width = contentWidth;
                    existingEntry.height = contentHeight;
                    return existingEntry;
                }
                // 文本变大超出原槽位，回退到独立纹理避免泄漏动态图集空间
                return null;
            }

            const size = Math.min(this.pageSize, ctx.$maxTextureSize || 2048);
            const slot = this.allocateSlot(this._glPages, surface.width, surface.height, () => {
                const tex = gl.createTexture();
                if (!tex) return null;
                tex[glContext] = gl;
                tex[UNPACK_PREMULTIPLY_ALPHA_WEBGL] = true;
                tex["smoothing"] = true;
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                return {
                    texture: tex,
                    width: size,
                    height: size,
                    cursorX: 0,
                    cursorY: 0,
                    rowHeight: 0,
                    spriteCount: 0
                };
            });
            if (!slot) return null;

            gl.bindTexture(gl.TEXTURE_2D, slot.page.texture);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, slot.x, slot.y, gl.RGBA, gl.UNSIGNED_BYTE, surface);
            return {
                texture: slot.page.texture,
                x: slot.x,
                y: slot.y,
                width: contentWidth,
                height: contentHeight,
                allocWidth: surface.width,
                allocHeight: surface.height,
                pageWidth: slot.page.width,
                pageHeight: slot.page.height,
                epoch: epoch,
                backend: "webgl"
            };
        }

        /**
         * WebGPU：将小尺寸文本 Canvas 合入动态图集（同尺寸或缩小支持原位覆盖更新，超限时返回 null 回退独立纹理）
         */
        public static insertOrUpdateTextWebGPU(ctx: WebGPURenderContext, surface: HTMLCanvasElement, existingEntry: DynamicAtlasEntry, contentWidth: number, contentHeight: number): DynamicAtlasEntry {
            if (!this.enabled || !ctx || !ctx.device || !surface) return null;
            if (contentWidth <= 0 || contentHeight <= 0 || surface.width <= 0 || surface.height <= 0) return null;
            if (surface.width > this.maxFrameSize || surface.height > this.maxFrameSize) return null;

            const epoch = ctx.deviceEpoch;
            if (this._gpuEpoch !== epoch) {
                this._gpuPages.length = 0;
                this._gpuEpoch = epoch;
            }

            const device = ctx.device;
            if (existingEntry && existingEntry.backend === "webgpu" && existingEntry.epoch === epoch) {
                const allocW = existingEntry.allocWidth || existingEntry.width;
                const allocH = existingEntry.allocHeight || existingEntry.height;
                if (surface.width <= allocW && surface.height <= allocH) {
                    device.queue.copyExternalImageToTexture(
                        { source: surface as any },
                        { texture: existingEntry.texture, origin: { x: existingEntry.x, y: existingEntry.y }, premultipliedAlpha: true },
                        { width: surface.width, height: surface.height }
                    );
                    existingEntry.width = contentWidth;
                    existingEntry.height = contentHeight;
                    return existingEntry;
                }
                return null;
            }

            const size = Math.min(this.pageSize, ctx.$maxTextureSize || 2048);
            const slot = this.allocateSlot(this._gpuPages, surface.width, surface.height, () => {
                const tex = device.createTexture({
                    size: { width: size, height: size },
                    format: ctx.preferredFormat,
                    usage: GPUTextureUsage.TEXTURE_BINDING |
                        GPUTextureUsage.COPY_DST |
                        GPUTextureUsage.RENDER_ATTACHMENT,
                });
                tex[UNPACK_PREMULTIPLY_ALPHA_WEBGL] = true;
                tex["_deviceEpoch"] = epoch;
                tex["smoothing"] = true;
                return {
                    texture: tex,
                    width: size,
                    height: size,
                    cursorX: 0,
                    cursorY: 0,
                    rowHeight: 0,
                    spriteCount: 0
                };
            });
            if (!slot) return null;

            device.queue.copyExternalImageToTexture(
                { source: surface as any },
                { texture: slot.page.texture, origin: { x: slot.x, y: slot.y }, premultipliedAlpha: true },
                { width: surface.width, height: surface.height }
            );
            return {
                texture: slot.page.texture,
                x: slot.x,
                y: slot.y,
                width: contentWidth,
                height: contentHeight,
                allocWidth: surface.width,
                allocHeight: surface.height,
                pageWidth: slot.page.width,
                pageHeight: slot.page.height,
                epoch: epoch,
                backend: "webgpu"
            };
        }

        /**
         * 释放所有动态图集页（可在大场景切换或上下文重建时调用）
         */
        public static reset(): void {
            for (let i = 0; i < this._glPages.length; i++) {
                const tex = this._glPages[i].texture;
                if (tex && egret.WebGLUtils && egret.WebGLUtils.deleteWebGLTexture) {
                    egret.WebGLUtils.deleteWebGLTexture(tex);
                }
            }
            this._glPages.length = 0;
            this._glEpoch = -1;

            const gpuCtx = egret.Capabilities.renderMode === "webgpu" ? WebGPURenderContext.getInstance() : null;
            for (let i = 0; i < this._gpuPages.length; i++) {
                const tex = this._gpuPages[i].texture;
                if (tex) {
                    if (gpuCtx) {
                        gpuCtx.deleteGPUTexture(tex);
                    } else if (tex.destroy) {
                        tex.destroy();
                    }
                }
            }
            this._gpuPages.length = 0;
            this._gpuEpoch = -1;
        }

        /**
         * 获取当前动态图集统计信息（方便控制台排查合图效果）
         */
        public static getStats(): { enabled: boolean, glPages: number, glSprites: number, gpuPages: number, gpuSprites: number, pageSize: number, maxFrameSize: number } {
            let glSprites = 0;
            for (let i = 0; i < this._glPages.length; i++) glSprites += this._glPages[i].spriteCount;
            let gpuSprites = 0;
            for (let i = 0; i < this._gpuPages.length; i++) gpuSprites += this._gpuPages[i].spriteCount;
            return {
                enabled: this.enabled,
                glPages: this._glPages.length,
                glSprites,
                gpuPages: this._gpuPages.length,
                gpuSprites,
                pageSize: this.pageSize,
                maxFrameSize: this.maxFrameSize
            };
        }
    }
}
