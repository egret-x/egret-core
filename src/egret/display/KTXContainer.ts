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

namespace egret {

    /**
     * Target GPU texture format selected for KTX2 / Basis Universal transcoding
     */
    export interface KTX2TargetFormat {
        /** Logical name, e.g. 'astc', 'bc7', 'etc2', 'bc3', 'bc1', 'pvrtc', 'etc1', 'rgba32' */
        name: string;
        /** WebGL/OpenGL compressed internalFormat, or 0 for uncompressed RGBA32 */
        glInternalFormat: number;
        /** Basis Universal transcoder_texture_format enum value */
        basisFormat: number;
    }

    /**
     * Result returned by a KTX2 transcoder
     */
    export interface KTX2TranscodeResult {
        width: number;
        height: number;
        /** WebGL/OpenGL compressed internalFormat, or 0 if data is uncompressed RGBA32 */
        glInternalFormat: number;
        /** Transcoded level-0 GPU compressed blocks or RGBA8 pixel bytes */
        data: Uint8Array;
    }

    /**
     * Pluggable KTX2 / BasisU transcoder interface
     */
    export interface IKTX2Transcoder {
        transcode(arrayBuffer: ArrayBuffer, targetFormat?: KTX2TargetFormat): Promise<KTX2TranscodeResult>;
    }

    /**
     * Pluggable Zstandard level decompressor for KTX2 supercompressionScheme === 2
     */
    export type KTX2ZstdDecompressor = (data: Uint8Array, uncompressedByteLength: number) => Promise<Uint8Array> | Uint8Array;

    /**
     * Manager for KTX2 Basis Universal (ETC1S/UASTC) transcoding and Zstd supercompression.
     * Supports pluggable custom transcoders as well as built-in Khronos basis_transcoder.js integration.
     */
    export class KTX2Transcoder {
        private static _transcoder: IKTX2Transcoder = null;
        private static _zstdDecompressor: KTX2ZstdDecompressor = null;

        /**
         * Register a custom KTX2 / BasisU transcoder
         */
        public static setTranscoder(transcoder: IKTX2Transcoder): void {
            this._transcoder = transcoder;
        }

        /**
         * Register a Zstd decompressor (e.g., fzstd.decompress or zstddec) for KTX2 supercompressionScheme === 2
         */
        public static setZstdDecompressor(fn: KTX2ZstdDecompressor): void {
            this._zstdDecompressor = fn;
        }

        public static hasTranscoder(): boolean {
            return !!this._transcoder;
        }

        public static hasZstdDecompressor(): boolean {
            return !!this._zstdDecompressor;
        }

        /**
         * Select the optimal target GPU texture format based on current hardware capabilities.
         * Priority: ASTC 4x4 > BC7 > ETC2 > BC3/BC1 > PVRTC > ETC1 > RGBA32 fallback.
         */
        public static selectTargetFormat(hasAlpha: boolean = true, width: number = 0, height: number = 0): KTX2TargetFormat {
            const caps = egret.Capabilities.supportedCompressedTexture || {} as SupportedCompressedTexture;
            if (caps.astc) {
                return { name: "astc", glInternalFormat: 0x93B0, basisFormat: 10 }; // cTFASTC_4x4_RGBA
            }
            if (caps.bptc) {
                return { name: "bc7", glInternalFormat: 0x8E8C, basisFormat: 6 }; // cTFBC7_RGBA
            }
            if (caps.etc2) {
                return { name: "etc2", glInternalFormat: 0x9278, basisFormat: 1 }; // cTFETC2_RGBA
            }
            if (caps.s3tc) {
                if (hasAlpha) {
                    return { name: "bc3", glInternalFormat: 0x83F3, basisFormat: 3 }; // cTFBC3_RGBA
                }
                return { name: "bc1", glInternalFormat: 0x83F0, basisFormat: 2 }; // cTFBC1_RGB
            }
            if (caps.pvrtc) {
                const isPotSquare = width > 0 && width === height && (width & (width - 1)) === 0;
                if (isPotSquare) {
                    if (hasAlpha) {
                        return { name: "pvrtc", glInternalFormat: 0x8C02, basisFormat: 9 }; // cTFPVRTC1_4_RGBA
                    }
                    return { name: "pvrtc", glInternalFormat: 0x8C00, basisFormat: 8 }; // cTFPVRTC1_4_RGB
                }
            }
            if (caps.etc1 && !hasAlpha) {
                return { name: "etc1", glInternalFormat: 0x8D64, basisFormat: 0 }; // cTFETC1_RGB
            }
            return { name: "rgba32", glInternalFormat: 0, basisFormat: 13 }; // cTFRGBA32
        }

        /**
         * Built-in adapter for the official Khronos basis_transcoder.js (BASIS factory or initialized module).
         * Usage: egret.KTX2Transcoder.useBasisTranscoder(BASIS);
         */
        public static useBasisTranscoder(basisModuleOrFactory: any, wasmOptions?: any): void {
            let modulePromise: Promise<any> = null;
            const getModule = (): Promise<any> => {
                if (!modulePromise) {
                    if (typeof basisModuleOrFactory === "function") {
                        modulePromise = Promise.resolve(basisModuleOrFactory(wasmOptions)).then((mod: any) => {
                            if (mod && typeof mod.initializeBasis === "function") {
                                mod.initializeBasis();
                            }
                            return mod;
                        });
                    } else {
                        if (basisModuleOrFactory && typeof basisModuleOrFactory.initializeBasis === "function") {
                            basisModuleOrFactory.initializeBasis();
                        }
                        modulePromise = Promise.resolve(basisModuleOrFactory);
                    }
                }
                return modulePromise;
            };

            this.setTranscoder({
                transcode(arrayBuffer: ArrayBuffer, targetFormat?: KTX2TargetFormat): Promise<KTX2TranscodeResult> {
                    return getModule().then((basisModule: any) => {
                        if (!basisModule || !basisModule.KTX2File) {
                            throw new Error("Invalid BasisU module: KTX2File constructor not found.");
                        }
                        const ktx2File = new basisModule.KTX2File(new Uint8Array(arrayBuffer));
                        try {
                            if (!ktx2File.isValid()) {
                                throw new Error("KTX2File is invalid.");
                            }
                            const width: number = ktx2File.getWidth();
                            const height: number = ktx2File.getHeight();
                            const hasAlpha: boolean = typeof ktx2File.getHasAlpha === "function" ? !!ktx2File.getHasAlpha() : true;
                            if (!ktx2File.startTranscoding()) {
                                throw new Error("KTX2File.startTranscoding() failed.");
                            }
                            const target = targetFormat || KTX2Transcoder.selectTargetFormat(hasAlpha, width, height);
                            const dstSize: number = ktx2File.getImageTranscodedSizeInBytes(0, 0, 0, target.basisFormat);
                            const dst = new Uint8Array(dstSize);
                            const ok: boolean = ktx2File.transcodeImage(dst, 0, 0, 0, target.basisFormat, 0, -1, -1);
                            if (!ok) {
                                throw new Error("KTX2File.transcodeImage() failed for format " + target.name);
                            }
                            return {
                                width,
                                height,
                                glInternalFormat: target.glInternalFormat,
                                data: dst
                            };
                        } finally {
                            if (typeof ktx2File.close === "function") {
                                ktx2File.close();
                            }
                            if (typeof ktx2File.delete === "function") {
                                ktx2File.delete();
                            }
                        }
                    });
                }
            });
        }

        /**
         * Transcode a KTX2 ArrayBuffer using the registered transcoder
         */
        public static transcode(arrayBuffer: ArrayBuffer, targetFormat?: KTX2TargetFormat): Promise<KTX2TranscodeResult> {
            if (!this._transcoder) {
                return Promise.reject(new Error("No KTX2 transcoder registered. Call egret.KTX2Transcoder.useBasisTranscoder(BASIS) or egret.KTX2Transcoder.setTranscoder(...) first."));
            }
            return this._transcoder.transcode(arrayBuffer, targetFormat);
        }

        /**
         * Decompress a Zstd-supercompressed KTX2 mip level
         */
        public static decompressZstd(data: Uint8Array, uncompressedByteLength: number): Promise<Uint8Array> {
            if (!this._zstdDecompressor) {
                return Promise.reject(new Error("No Zstd decompressor registered. Call egret.KTX2Transcoder.setZstdDecompressor(fn) first."));
            }
            return Promise.resolve(this._zstdDecompressor(data, uncompressedByteLength));
        }

        /**
         * Convert a KTX2TranscodeResult (either GPU compressed blocks or RGBA32 fallback) into a renderable BitmapData
         */
        public static createBitmapDataFromResult(result: KTX2TranscodeResult, sourceBuffer?: ArrayBuffer): egret.BitmapData {
            if (result.glInternalFormat !== 0) {
                const bitmapData = new egret.BitmapData(sourceBuffer || result.data.buffer);
                bitmapData.format = "ktx";
                const compressedData = new egret.CompressedTextureData();
                compressedData.glInternalFormat = result.glInternalFormat;
                compressedData.width = result.width;
                compressedData.height = result.height;
                compressedData.byteArray = result.data;
                compressedData.face = 0;
                compressedData.level = 0;
                bitmapData.$setCompressed2dTextureData([compressedData]);
                bitmapData.width = result.width;
                bitmapData.height = result.height;
                return bitmapData;
            }
            // Uncompressed RGBA32 fallback -> render via canvas BitmapData
            const canvas = egret.sys.createCanvas(result.width, result.height);
            const ctx = egret.sys.getContext2d(canvas);
            if (ctx) {
                const imageData = ctx.createImageData(result.width, result.height);
                imageData.data.set(result.data);
                ctx.putImageData(imageData, 0, 0);
            }
            const bitmapData = new egret.BitmapData(canvas);
            bitmapData.width = result.width;
            bitmapData.height = result.height;
            return bitmapData;
        }
    }

    /** !!!!!!!!inspired by Babylon.js!!!!!!!!!!!!!
     * for description see https://www.khronos.org/opengles/sdk/tools/KTX/
     * for file layout see https://www.khronos.org/opengles/sdk/tools/KTX/file_format_spec/
     * Current families are astc, dxt/bc, pvrtc, etc2, & etc1. Supports KTX1 and KTX2 (raw, Zstd, BasisU).
     * @returns The extension selected.
     */
    export class KTXContainer {

        private static readonly HEADER_LEN = 12 + (13 * 4); // identifier + header elements (not including key value meta-data pairs)

        // load types
        private static readonly COMPRESSED_2D = 0; // uses a gl.compressedTexImage2D()
        private static readonly COMPRESSED_3D = 1; // uses a gl.compressedTexImage3D()
        private static readonly TEX_2D = 2; // uses a gl.texImage2D()
        private static readonly TEX_3D = 3; // uses a gl.texImage3D()

        // elements of the header
        /**
         * Gets the openGL type
         */
        public glType: number;
        /**
         * Gets the openGL type size
         */
        public glTypeSize: number;
        /**
         * Gets the openGL format
         */
        public glFormat: number;
        /**
         * Gets the openGL internal format
         */
        public glInternalFormat: number;
        /**
         * Gets the base internal format
         */
        public glBaseInternalFormat: number;
        /**
         * Gets image width in pixel
         */
        public pixelWidth: number;
        /**
         * Gets image height in pixel
         */
        public pixelHeight: number;
        /**
         * Gets image depth in pixels
         */
        public pixelDepth: number;
        /**
         * Gets the number of array elements
         */
        public numberOfArrayElements: number;
        /**
         * Gets the number of faces
         */
        public numberOfFaces: number;
        /**
         * Gets the number of mipmap levels
         */
        public numberOfMipmapLevels: number;
        /**
         * Gets the bytes of key value data
         */
        public bytesOfKeyValueData: number;
        /**
         * Gets the load type
         */
        public loadType: number;
        /**
         * If the container has been made invalid (eg. constructor failed to correctly load array buffer)
         */
        public isInvalid = false;

        /**
         * Whether the parsed container is KTX2 format
         */
        public isKTX2 = false;

        /**
         * Vulkan VkFormat from KTX2 header (0 indicates BasisU ETC1S/UASTC)
         */
        public vkFormat = 0;

        /**
         * KTX2 supercompression scheme (0=None, 1=BasisLZ, 2=Zstandard)
         */
        public supercompressionScheme = 0;

        /**
         * True when this KTX2 requires async transcoding (BasisU) or Zstd decompression before GPU upload
         */
        public needsTranscode = false;

        private _ktx2Levels: Array<{ byteOffset: number, byteLength: number, uncompressedByteLength: number }> = null;

        /**
         * Map Vulkan VkFormat (used in KTX2) to WebGL/OpenGL compressed internalFormat
         */
        private static vkFormatToGLInternalFormat(vkFormat: number): number {
            // ASTC 4x4 .. 12x12 (UNORM: 157,159..183 -> 0x93B0..0x93BD; SRGB: 158,160..184 -> 0x93D0..0x93DD)
            if (vkFormat >= 157 && vkFormat <= 184) {
                const idx = (vkFormat - 157) >> 1;
                return ((vkFormat - 157) & 1) === 0 ? (0x93B0 + idx) : (0x93D0 + idx);
            }
            switch (vkFormat) {
                case 131: return 0x83F0; // BC1 RGB UNORM
                case 132: return 0x8C4C; // BC1 RGB SRGB
                case 133: return 0x83F1; // BC1 RGBA UNORM
                case 134: return 0x8C4D; // BC1 RGBA SRGB
                case 135: return 0x83F2; // BC2 UNORM
                case 136: return 0x8C4E; // BC2 SRGB
                case 137: return 0x83F3; // BC3 UNORM
                case 138: return 0x8C4F; // BC3 SRGB
                case 145: return 0x8E8C; // BC7 UNORM
                case 146: return 0x8E8D; // BC7 SRGB
                case 147: return 0x9274; // ETC2 RGB8 UNORM
                case 148: return 0x9275; // ETC2 RGB8 SRGB
                case 149: return 0x9276; // ETC2 RGB8A1 UNORM
                case 150: return 0x9277; // ETC2 RGB8A1 SRGB
                case 151: return 0x9278; // ETC2 RGBA8 UNORM
                case 152: return 0x9279; // ETC2 RGBA8 SRGB
                default: return 0;
            }
        }

        /**
         * Creates a new KhronosTextureContainer (supports KTX1 and KTX2)
         * @param arrayBuffer contents of the KTX/KTX2 container file
         * @param facesExpected should be either 1 or 6, based whether a cube texture or or
         * @param threeDExpected provision for indicating that data should be a 3D texture, not implemented
         * @param textureArrayExpected provision for indicating that data should be a texture array, not implemented
         */
        constructor(/** contents of the KTX container file */public arrayBuffer: any, facesExpected: number, threeDExpected?: boolean, textureArrayExpected?: boolean) {
            const identifier = new Uint8Array(this.arrayBuffer, 0, 12);
            const isKTX1 =
                identifier[0] === 0xAB && identifier[1] === 0x4B && identifier[2] === 0x54 && identifier[3] === 0x58 &&
                identifier[4] === 0x20 && identifier[5] === 0x31 && identifier[6] === 0x31 && identifier[7] === 0xBB &&
                identifier[8] === 0x0D && identifier[9] === 0x0A && identifier[10] === 0x1A && identifier[11] === 0x0A;
            const isKTX2 = !isKTX1 &&
                identifier[0] === 0xAB && identifier[1] === 0x4B && identifier[2] === 0x54 && identifier[3] === 0x58 &&
                identifier[4] === 0x20 && identifier[5] === 0x32 && identifier[6] === 0x30 && identifier[7] === 0xBB &&
                identifier[8] === 0x0D && identifier[9] === 0x0A && identifier[10] === 0x1A && identifier[11] === 0x0A;

            if (!isKTX1 && !isKTX2) {
                this.isInvalid = true;
                console.error("texture missing KTX/KTX2 identifier");
                return;
            }

            if (isKTX2) {
                this.isKTX2 = true;
                this._parseKTX2(facesExpected);
                return;
            }

            // load the reset of the header in native 32 bit uint
            const dataSize = Uint32Array.BYTES_PER_ELEMENT;
            const headerDataView = new DataView(this.arrayBuffer, 12, 13 * dataSize);
            const endianness = headerDataView.getUint32(0, true);
            const littleEndian = endianness === 0x04030201;

            this.glType = headerDataView.getUint32(1 * dataSize, littleEndian); // must be 0 for compressed textures
            this.glTypeSize = headerDataView.getUint32(2 * dataSize, littleEndian); // must be 1 for compressed textures
            this.glFormat = headerDataView.getUint32(3 * dataSize, littleEndian); // must be 0 for compressed textures
            this.glInternalFormat = headerDataView.getUint32(4 * dataSize, littleEndian); // the value of arg passed to gl.compressedTexImage2D(,,x,,,,)
            this.glBaseInternalFormat = headerDataView.getUint32(5 * dataSize, littleEndian); // specify GL_RGB, GL_RGBA, GL_ALPHA, etc (un-compressed only)
            this.pixelWidth = headerDataView.getUint32(6 * dataSize, littleEndian); // level 0 value of arg passed to gl.compressedTexImage2D(,,,x,,,)
            this.pixelHeight = headerDataView.getUint32(7 * dataSize, littleEndian); // level 0 value of arg passed to gl.compressedTexImage2D(,,,,x,,)
            this.pixelDepth = headerDataView.getUint32(8 * dataSize, littleEndian); // level 0 value of arg passed to gl.compressedTexImage3D(,,,,,x,,)
            this.numberOfArrayElements = headerDataView.getUint32(9 * dataSize, littleEndian); // used for texture arrays
            this.numberOfFaces = headerDataView.getUint32(10 * dataSize, littleEndian); // used for cubemap textures, should either be 1 or 6
            this.numberOfMipmapLevels = headerDataView.getUint32(11 * dataSize, littleEndian); // number of levels; disregard possibility of 0 for compressed textures
            this.bytesOfKeyValueData = headerDataView.getUint32(12 * dataSize, littleEndian); // the amount of space after the header for meta-data

            // Make sure we have a compressed type.  Not only reduces work, but probably better to let dev know they are not compressing.
            if (this.glType !== 0) {
                console.error("only compressed formats currently supported");
                return;
            } else {
                // value of zero is an indication to generate mipmaps @ runtime.  Not usually allowed for compressed, so disregard.
                this.numberOfMipmapLevels = Math.max(1, this.numberOfMipmapLevels);
            }

            if (this.pixelHeight === 0 || this.pixelDepth !== 0) {
                console.error("only 2D textures currently supported");
                return;
            }

            if (this.numberOfArrayElements !== 0) {
                console.error("texture arrays not currently supported");
                return;
            }

            if (this.numberOfFaces !== facesExpected) {
                console.error("number of faces expected" + facesExpected + ", but found " + this.numberOfFaces);
                return;
            }
            // we now have a completely validated file, so could use existence of loadType as success
            // would need to make this more elaborate & adjust checks above to support more than one load type
            this.loadType = KTXContainer.COMPRESSED_2D;
        }

        private _parseKTX2(facesExpected: number): void {
            if (this.arrayBuffer.byteLength < 80) {
                this.isInvalid = true;
                console.error("KTX2 file is too small");
                return;
            }
            const header = new DataView(this.arrayBuffer, 12, 68);
            this.vkFormat = header.getUint32(0, true);
            this.glType = 0;
            this.glTypeSize = header.getUint32(4, true);
            this.glFormat = 0;
            this.pixelWidth = header.getUint32(8, true);
            this.pixelHeight = header.getUint32(12, true);
            this.pixelDepth = header.getUint32(16, true);
            this.numberOfArrayElements = header.getUint32(20, true);
            this.numberOfFaces = header.getUint32(24, true);
            this.numberOfMipmapLevels = Math.max(1, header.getUint32(28, true));
            this.supercompressionScheme = header.getUint32(32, true);

            if (this.pixelHeight === 0 || this.pixelDepth !== 0) {
                this.isInvalid = true;
                console.error("only 2D KTX2 textures currently supported");
                return;
            }
            if (this.numberOfArrayElements !== 0) {
                this.isInvalid = true;
                console.error("KTX2 texture arrays not currently supported");
                return;
            }
            if (this.numberOfFaces !== facesExpected) {
                this.isInvalid = true;
                console.error("number of faces expected " + facesExpected + ", but found " + this.numberOfFaces);
                return;
            }

            const levelIndexOffset = 80;
            const levelIndexBytes = this.numberOfMipmapLevels * 24;
            if (this.arrayBuffer.byteLength < levelIndexOffset + levelIndexBytes) {
                this.isInvalid = true;
                console.error("KTX2 level index truncated");
                return;
            }
            const levelView = new DataView(this.arrayBuffer, levelIndexOffset, levelIndexBytes);
            this._ktx2Levels = [];
            for (let level = 0; level < this.numberOfMipmapLevels; level++) {
                const base = level * 24;
                const byteOffset = levelView.getUint32(base, true) + levelView.getUint32(base + 4, true) * 0x100000000;
                const byteLength = levelView.getUint32(base + 8, true) + levelView.getUint32(base + 12, true) * 0x100000000;
                const uncompressedByteLength = levelView.getUint32(base + 16, true) + levelView.getUint32(base + 20, true) * 0x100000000;
                this._ktx2Levels.push({ byteOffset, byteLength, uncompressedByteLength });
            }

            // Basis Universal (vkFormat === 0) or BasisLZ supercompression (scheme === 1) -> requires async transcoder
            if (this.vkFormat === 0 || this.supercompressionScheme === 1) {
                this.glInternalFormat = 0;
                this.needsTranscode = true;
                this.loadType = KTXContainer.COMPRESSED_2D;
                return;
            }

            const glInternalFormat = KTXContainer.vkFormatToGLInternalFormat(this.vkFormat);
            if (glInternalFormat === 0) {
                this.isInvalid = true;
                console.error("Unsupported KTX2 vkFormat: " + this.vkFormat);
                return;
            }
            this.glInternalFormat = glInternalFormat;

            // Zstandard supercompression (scheme === 2) with known GPU vkFormat -> requires async Zstd decompression
            if (this.supercompressionScheme === 2) {
                this.needsTranscode = true;
                this.loadType = KTXContainer.COMPRESSED_2D;
                return;
            }

            if (this.supercompressionScheme !== 0) {
                this.isInvalid = true;
                console.error("Unsupported KTX2 supercompression scheme: " + this.supercompressionScheme);
                return;
            }

            this.loadType = KTXContainer.COMPRESSED_2D;
        }

        /**
         * Get raw compressed bytes and expected uncompressed length for a KTX2 mip level (used for Zstd decompression)
         */
        public getKTX2LevelInfo(level: number = 0): { data: Uint8Array, uncompressedByteLength: number } {
            if (!this.isKTX2 || !this._ktx2Levels || level < 0 || level >= this._ktx2Levels.length) {
                return null;
            }
            const entry = this._ktx2Levels[level];
            return {
                data: new Uint8Array(this.arrayBuffer, entry.byteOffset, entry.byteLength),
                uncompressedByteLength: entry.uncompressedByteLength
            };
        }

        /**
         * Uploads KTX content to a BitmapData.
         * It is assumed that the texture has already been created & is currently bound
         * @hidden
         */
        public uploadLevels(bitmapData: egret.BitmapData, loadMipmaps: boolean): void {
            if (this.loadType === KTXContainer.COMPRESSED_2D && !this.needsTranscode) {
                this._upload2DCompressedLevels(bitmapData, loadMipmaps);
            }
        }

        private _upload2DCompressedLevels(bitmapData: egret.BitmapData, loadMipmaps: boolean): void {
            bitmapData.clearCompressedTextureData();

            let width = this.pixelWidth;
            let height = this.pixelHeight;
            const mipmapCount = loadMipmaps ? this.numberOfMipmapLevels : 1;

            if (this.isKTX2 && this._ktx2Levels) {
                for (let level = 0; level < mipmapCount; level++) {
                    const entry = this._ktx2Levels[level];
                    const faceSize = Math.floor(entry.byteLength / this.numberOfFaces);
                    const levelData: egret.CompressedTextureData[] = [];
                    for (let face = 0; face < this.numberOfFaces; face++) {
                        const byteArray = new Uint8Array(this.arrayBuffer, entry.byteOffset + face * faceSize, faceSize);
                        const compressedData = new egret.CompressedTextureData;
                        compressedData.glInternalFormat = this.glInternalFormat;
                        compressedData.width = width;
                        compressedData.height = height;
                        compressedData.byteArray = byteArray;
                        compressedData.face = face;
                        compressedData.level = level;
                        levelData.push(compressedData);
                    }
                    bitmapData.$setCompressed2dTextureData(levelData);
                    width = Math.max(1.0, width * 0.5);
                    height = Math.max(1.0, height * 0.5);
                }
            } else {
                // initialize width & height for level 1
                let dataOffset = KTXContainer.HEADER_LEN + this.bytesOfKeyValueData;

                for (let level = 0; level < mipmapCount; level++) {

                    const imageSize = new Int32Array(this.arrayBuffer, dataOffset, 1)[0]; // size per face, since not supporting array cubemaps
                    dataOffset += 4; //image data starts from next multiple of 4 offset. Each face refers to same imagesize field above.

                    const levelData: egret.CompressedTextureData[] = [];
                    for (let face = 0; face < this.numberOfFaces; face++) {

                        const byteArray = new Uint8Array(this.arrayBuffer, dataOffset, imageSize);

                        const compressedData = new egret.CompressedTextureData;
                        compressedData.glInternalFormat = this.glInternalFormat;
                        compressedData.width = width;
                        compressedData.height = height;
                        compressedData.byteArray = byteArray;
                        compressedData.face = face;
                        compressedData.level = level;
                        levelData.push(compressedData);

                        dataOffset += imageSize; // add size of the image for the next face/mipmap
                        dataOffset += 3 - ((imageSize + 3) % 4); // add padding for odd sized image
                    }
                    bitmapData.$setCompressed2dTextureData(levelData);

                    width = Math.max(1.0, width * 0.5);
                    height = Math.max(1.0, height * 0.5);
                }
            }
            const compressed2d = bitmapData.getCompressed2dTextureData();
            if (compressed2d) {
                bitmapData.width = compressed2d.width;
                bitmapData.height = compressed2d.height;
            }
        }
    }

}
