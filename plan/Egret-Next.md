# Egret-Next 一体化 2D/3D 引擎与 Go 编辑器架构设计方案

> 本文档整理了 Egret 自研升级为“现代 2D+3D 一体化引擎 + Golang 工具链与 Wails 桌面编辑器”的完整架构设计，作为从零启动项目设计与开发的基线文档。

## 1. 背景调研与技术路线选型

### 1.1 现有 Egret 体系诊断

| 仓库/版本 | 核心优势 | 核心短板与技术债 |
| --- | --- | --- |
| **Egret 5.4.2** | WebGL/Canvas/Native 运行时完整；业务侧已沉淀 ASTC 纹理、鸿蒙识别、EUI 滚动绕过 `Validator` 与 `$dirtyFlags` 位掩码优化 | 老旧自研 CLI 与构建链、TS 版本与 npm 生态受限、纯 2D 架构（`3d/` 仅含 3.8KB `EgretPro.ts` 桥接壳） |
| **Egret-v6** | Rush + pnpm Monorepo 拆分清晰；外围库（`eui`/`tween`/`assetsmanager`/`audio`）改用 ESM；引入 Webpack 5 与独立 `eui-compiler` | 核心运行时仍为 5.4.1 底子；半 ESM 半 `namespace` 割裂（靠正则修补 `.d.ts`）；缺失 Web 平台与 WebGL 渲染后端；官方已停更 |
| **Egret3D (1.4.0)** | 内置 ECS（`paper`）与基础 3D 组件，体积相对克制 | 纯 WebGL 1.0（无 VAO / Instancing / UBO / 交错 VBO）；绑定已废弃的 `KHR_techniques_webgl`；ES5 + 130 行手动 `files` 排序；面向对象稀疏数组 ECS 存在性能债；强依赖停更的 Egret Pro 编辑器 |

### 1.2 外部标杆引擎架构借鉴

| 参考引擎 | 值得吸收的核心设计 | 不照搬的部分 |
| --- | --- | --- |
| **LayaAir 3.4.4** | `RenderDriver`（`RenderDevice` + `2DRenderPass` + `3DRenderPass`）统一 WebGL/WebGPU；2D/3D 双轨节点并存；Rollup + esbuild 现代按需裁剪构建 | — |
| **Cocos Creator 3.8.9** | 类 Vulkan 的 `GFX` RHI 抽象；`Batcher2D` 将 2D 合批为标准 `DrawBatch2D` 进入统一渲染流；独立 `PAL` 平台抽象层；`.meta` 主/子资产 UUID 机制 | 不推翻 2D 显示列表将 UI 强塞进全 3D `Node`（避免老 EUI 与业务重写） |
| **Godot 4.6-dev** | `Node2D` / `Node3D` / `Control(UI)` 节点分治 + `Viewport/SubViewport` 统一合成；场景树与底层渲染服务（`RenderingServer`）解耦；源码与派生缓存物理隔离 | 不采用 C++ + WASM 出 Web 路线（规避 10–25MB WASM 大包与微信/抖音小游戏 4MB 主包限制） |

### 1.3 最终目标技术栈定型

- **工具链与编辑器后端（Golang）**：单二进制跨平台交付，原生内嵌 Go 版 `esbuild`（`[github.com/evanw/esbuild/pkg/api](https://github.com/evanw/esbuild/pkg/api)`），高并发资产处理（合图、ASTC/KTX2 压缩、glTF 优化、EXML 编译）。
- **桌面编辑器（Wails = Go 后端 + 系统 WebView 前端）**：界面用 Web 前端编写，中间视口直接运行同一份 TS 引擎实现所见即所得。
- **引擎运行时（纯 TS/JS）**：保留 H5 与微信/抖音小游戏的小包体、秒开与分包裁剪优势；内部采用标准 ESM，对外输出双模产物（ESM + 全局 IIFE & `.d.ts`）。
- **游戏业务开发语言**：继续完整支持**全局 `namespace` 的 TypeScript** 零迁移成本开发，同时兼容新模块逐步采用 ESM。

## 2. 引擎运行时架构（2D + 3D + EUI 一体化）

### 2.1 总体分层

1. **节点与场景层（分治 + Viewport 合成）**
   - 统一 `Node` 基类下并存三套专精子树：**`DisplayObject`（2D）**、**`EUI`（独立布局与皮肤 UI 树）**、**`Node3D`（3D Transform + 组件化 `MeshRenderer` / `SkinnedMeshRenderer` / `Camera` / `Light`）**。
   - 引入 **`SubViewport`**：将 3D 相机渲染到 `RenderTexture`，零拷贝作为 `egret.Texture` 挂进 `eui.Image`，自然解决 2D/3D 任意 Z 轴穿插，且不破坏 UI 2D 布局习惯。
2. **渲染抽象层 RHI（`RenderDevice`）**
   - 抽离独立图形设备接口，统一封装 `Device`、`Buffer`、`VAO`、`Texture`、`Framebuffer`、`PipelineState`、`Shader`，消灭直接散落调用裸 `gl.*`。
   - 默认后端为 **WebGL2**（向下兼容 WebGL1，预留 **WebGPU** 后端）。
   - 2D 重构为 `Batcher2D` → `2DRenderPass`；3D 全面对齐标准 **glTF 2.0 / GLB**（PBR、GPU 骨骼蒙皮、Instancing、KTX2/ASTC）→ `3DRenderPass`。两者共享同一个 `RenderDevice` 状态机。
3. **平台抽象层（PAL）**
   - 将 Web、微信小游戏、抖音小游戏、鸿蒙、原生套壳的 Canvas、WebGL/WebGPU 上下文、音频、文件系统、字体、触摸和压缩纹理扩展收口到独立 PAL 层。

### 2.2 过渡期 3D 落地策略（Egret 5.4.2 + Three.js）

在自研 `3DRenderPass` 成熟前，可先用 **Three.js** 快速补齐 3D 能力，按业务需求分三级演进：

1. **双 Canvas 叠层**：Three.js 渲染底层/顶层 Canvas（`pointer-events: none` 透传交互给 Egret），与 Egret 主 Canvas 上下文完全隔离，零状态污染，适合背景 3D 或全屏特效。
2. **离屏 Texture**：Three.js 渲染到离屏 `<canvas>`，包装为 `egret.BitmapData`（**必须设 `bitmapData.$deleteSource = false`** 防止 `WebGLRenderContext.getWebGLTexture` 首帧上传后清空 `source`），后续帧复用 `bitmapData.webGLTexture` 调用 `updateTexture` + `BitmapData.$invalidate` 原地刷新。多视图必须共享单个全局 `WebGLRenderer`。
3. **共享 WebGL2 上下文（零拷贝）**：由 Three.js 先创建 WebGL2 上下文（必须带 `stencil: true, depth: true, alpha: true`），传入 `egret.web.WebGLRenderContext.getInstance(w, h, gl)` 并开启 `egret.pro.egret2dDriveMode = true`。

#### 共享 WebGL 上下文双向状态隔离清单

- **Egret → Three.js**：每帧渲染 Three.js 前直接调用 `threeRenderer.resetState()`。
- **Three.js → Egret**：在调用 Egret 原生 `$beforeRender()` 之前，必须补齐以下易遗漏状态：

```ts
export function restoreEgretGLState(
    egretCtx: egret.web.WebGLRenderContext,
    maxAttribsToReset: number = 8
): void {
    const gl = egretCtx.context as WebGL2RenderingContext;

    // 1. 最先解绑 VAO，防止后续 bindBuffer/vertexAttribPointer 污染 Three.js 几何体 VAO
    if (typeof gl.bindVertexArray === 'function') {
        gl.bindVertexArray(null);
    } else {
        const vaoExt = gl.getExtension('OES_vertex_array_object');
        if (vaoExt) vaoExt.bindVertexArrayOES(null);
    }

    // 2. 清理高位 vertexAttribArray 及 instancing divisor
    const instExt = typeof gl.vertexAttribDivisor === 'function'
        ? null
        : gl.getExtension('ANGLE_instanced_arrays');
    for (let i = 0; i < maxAttribsToReset; i++) {
        gl.disableVertexAttribArray(i);
        if (typeof gl.vertexAttribDivisor === 'function') {
            gl.vertexAttribDivisor(i, 0);
        } else if (instExt) {
            instExt.vertexAttribDivisorANGLE(i, 0);
        }
    }

    // 3. 恢复 FBO、裁剪与视口
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, egretCtx.surface.width, egretCtx.surface.height);

    // 4. 恢复混合方程、模板掩码与像素存储（防止 Egret 动态纹理上下颠倒）
    gl.blendEquation(gl.FUNC_ADD);
    gl.stencilMask(0xff);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);

    // 5. 复用 Egret 原生 $beforeRender
    egretCtx.$beforeRender();
}
```

## 3. Golang 后端构建工具链设计（`egret-go`）

### 3.1 核心编译策略

针对全局 `namespace` TS 业务代码，**不采用 ESM `import` 打包**（避免 `esbuild` 把各文件 `namespace` 隔离在模块私有作用域），而是采用 **“单文件脚本模式 `esbuild.Transform` 内存缓存 + 继承链拓扑排序拼接”**：
- **开发态**：改 1 个 `.ts` 文件只重编该文件并在内存重新拼接，耗时 `< 15ms`；后台异步运行 `tsc --noEmit --watch` 推送完整类型诊断。
- **发布态**：对拼接产物再用 `esbuild` 统一压缩、宏替换（`DEBUG=false`），并按平台（H5 / 微信小游戏 / 鸿蒙）通过 `TargetAdapter` 输出分包与 `globalThis` 挂载。
- **引擎自身**：源码全量 ESM，通过 `esbuild` 同时构建 ESM 包和 IIFE 全局包（挂到 `globalThis.egret / eui / egret3d / RES`）+ 合并后的全局 `.d.ts`。

### 3.2 工具链目录结构

```text
egret-go/
├── go.mod                      // esbuild, fsnotify, gorilla/websocket, cobra, wails
├── cmd/
│   └── egret/
│       └── main.go             // CLI 入口: dev / build / publish / editor
└── internal/
    ├── config/
    │   └── project.go          // 解析 egret.project.json / tsconfig.json
    ├── tsgraph/
    │   ├── scanner.go          // 提取每文件的 namespace / class / extends / implements
    │   └── toposort.go         // Kahn 拓扑排序（父类先于子类）+ 环检测 + 字典序兜底
    ├── reflect/
    │   └── inject.go           // 自动追加 __reflect(Cls.prototype, "ns.Cls", ["ns.IFoo"])
    ├── bundler/
    │   ├── cache.go            // 单文件 esbuild.Transform 内存缓存
    │   └── builder.go          // 并发转译、拓扑拼接与发布压缩
    ├── exml/
    │   ├── parser.go           // Go encoding/xml 解析 .exml AST
    │   └── emitter.go          // 输出皮肤 JS/JSON 与 .d.ts，支持单文件热替换
    ├── assets/
    │   └── assetdb.go          // .meta UUID 索引、依赖图、ImportKey 增量缓存与并发导入
    ├── editor/
    │   └── service.go          // Wails RPC Service、自写防回环保存与事件广播
    └── server/
        ├── watcher.go          // fsnotify 防抖监听 (.ts / .exml / assets)
        └── devserver.go        // 静态资源/二进制流 HTTP 服务 + WebSocket HMR
```

### 3.3 核心模块代码骨架

#### 符号扫描与拓扑排序（`internal/tsgraph`）

> 生产阶段建议将正则替换为 `tree-sitter-typescript` 以准确处理注释、嵌套 `namespace` 和静态属性依赖。

```go
package tsgraph

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

type ClassMeta struct {
	Namespace  string
	Name       string
	FullName   string
	Extends    string
	Implements []string
}

type FileUnit struct {
	Path    string
	Content string
	Classes []ClassMeta
}

var (
	reNamespace = regexp.MustCompile(`(?m)^\s*(?:export\s+)?namespace\s+([\w.]+)\s*\{`)
	reClassDecl = regexp.MustCompile(`(?m)^\s*(?:export\s+)?(?:abstract\s+)?class\s+(\w+)(?:<[^>]*>)?(?:\s+extends\s+([\w.]+))?(?:\s+implements\s+([^{]+))?\s*\{`)
)

func ParseFile(path, content string) *FileUnit {
	unit := &FileUnit{Path: path, Content: content}
	ns := ""
	if m := reNamespace.FindStringSubmatch(content); len(m) > 1 {
		ns = m[1]
	}

	for _, m := range reClassDecl.FindAllStringSubmatch(content, -1) {
		clsName := m[1]
		fullName := clsName
		if ns != "" {
			fullName = ns + "." + clsName
		}

		ext := strings.TrimSpace(m[2])
		if ext != "" && !strings.Contains(ext, ".") && ns != "" {
			ext = ns + "." + ext
		}

		var impls []string
		if rawImpl := strings.TrimSpace(m[3]); rawImpl != "" {
			for _, item := range strings.Split(rawImpl, ",") {
				iface := strings.TrimSpace(strings.Split(item, "<")[0])
				if iface != "" {
					if !strings.Contains(iface, ".") && ns != "" {
						iface = ns + "." + iface
					}
					impls = append(impls, iface)
				}
			}
		}

		unit.Classes = append(unit.Classes, ClassMeta{
			Namespace:  ns,
			Name:       clsName,
			FullName:   fullName,
			Extends:    ext,
			Implements: impls,
		})
	}
	return unit
}

func TopoSort(units []*FileUnit) ([]*FileUnit, error) {
	symbolToFile := make(map[string]string, len(units)*2)
	unitByPath := make(map[string]*FileUnit, len(units))
	for _, u := range units {
		unitByPath[u.Path] = u
		for _, c := range u.Classes {
			symbolToFile[c.FullName] = u.Path
		}
	}

	inDegree := make(map[string]int, len(units))
	adj := make(map[string][]string, len(units))
	for _, u := range units {
		inDegree[u.Path] = 0
	}

	for _, u := range units {
		seenParent := make(map[string]bool)
		for _, c := range u.Classes {
			if c.Extends == "" {
				continue
			}
			if parentFile, ok := symbolToFile[c.Extends]; ok && parentFile != u.Path && !seenParent[parentFile] {
				seenParent[parentFile] = true
				adj[parentFile] = append(adj[parentFile], u.Path)
				inDegree[u.Path]++
			}
		}
	}

	var ready []string
	for p, deg := range inDegree {
		if deg == 0 {
			ready = append(ready, p)
		}
	}
	sort.Strings(ready)

	var sorted []*FileUnit
	for len(ready) > 0 {
		curr := ready[0]
		ready = ready[1:]
		sorted = append(sorted, unitByPath[curr])

		for _, next := range adj[curr] {
			inDegree[next]--
			if inDegree[next] == 0 {
				ready = append(ready, next)
				sort.Strings(ready)
			}
		}
	}

	if len(sorted) != len(units) {
		return nil, fmt.Errorf("检测到循环继承依赖，请检查类继承链")
	}
	return sorted, nil
}
```

#### `__reflect` 自动注入（`internal/reflect/inject.go`）

```go
package reflect

import (
	"fmt"
	"strings"

	"egret-go/internal/tsgraph"
)

func AppendReflectJS(jsCode string, classes []tsgraph.ClassMeta) string {
	if len(classes) == 0 {
		return jsCode
	}
	var sb strings.Builder
	sb.WriteString(jsCode)
	sb.WriteString("\n")
	for _, c := range classes {
		if len(c.Implements) > 0 {
			quoted := make([]string, len(c.Implements))
			for i, iface := range c.Implements {
				quoted[i] = fmt.Sprintf("%q", iface)
			}
			sb.WriteString(fmt.Sprintf("__reflect(%s.prototype, %q, [%s]);\n", c.FullName, c.FullName, strings.Join(quoted, ",")))
		} else {
			sb.WriteString(fmt.Sprintf("__reflect(%s.prototype, %q);\n", c.FullName, c.FullName))
		}
	}
	return sb.String()
}
```

#### 内嵌 `esbuild` 增量构建器（`internal/bundler/builder.go`）

```go
package bundler

import (
	"bytes"
	"fmt"
	"os"
	"sync"

	"egret-go/internal/reflect"
	"egret-go/internal/tsgraph"
	"github.com/evanw/esbuild/pkg/api"
)

type cachedEntry struct {
	modTime int64
	unit    *tsgraph.FileUnit
	jsCode  string
}

type Builder struct {
	mu    sync.RWMutex
	cache map[string]*cachedEntry
}

func NewBuilder() *Builder {
	return &Builder{cache: make(map[string]*cachedEntry)}
}

func (b *Builder) CompileFile(filePath string, isRelease bool) (*tsgraph.FileUnit, string, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, "", err
	}
	mtime := info.ModTime().UnixNano()

	b.mu.RLock()
	if entry, ok := b.cache[filePath]; ok && entry.modTime == mtime {
		b.mu.RUnlock()
		return entry.unit, entry.jsCode, nil
	}
	b.mu.RUnlock()

	raw, err := os.ReadFile(filePath)
	if err != nil {
		return nil, "", err
	}
	src := string(raw)
	unit := tsgraph.ParseFile(filePath, src)

	define := map[string]string{"DEBUG": "true", "RELEASE": "false"}
	if isRelease {
		define = map[string]string{"DEBUG": "false", "RELEASE": "true"}
	}

	res := api.Transform(src, api.TransformOptions{
		Loader:     api.LoaderTS,
		Target:     api.ES2017,
		Sourcefile: filePath,
		Define:     define,
	})
	if len(res.Errors) > 0 {
		return nil, "", fmt.Errorf("%s: %s", filePath, res.Errors[0].Text)
	}

	jsOut := reflect.AppendReflectJS(string(res.Code), unit.Classes)

	b.mu.Lock()
	b.cache[filePath] = &cachedEntry{modTime: mtime, unit: unit, jsCode: jsOut}
	b.mu.Unlock()

	return unit, jsOut, nil
}

func (b *Builder) BuildGameBundle(tsFiles []string, isRelease bool) ([]byte, error) {
	units := make([]*tsgraph.FileUnit, len(tsFiles))
	jsMap := make(map[string]string, len(tsFiles))
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		firstErr error
	)

	for i, file := range tsFiles {
		wg.Add(1)
		go func(idx int, path string) {
			defer wg.Done()
			unit, js, err := b.CompileFile(path, isRelease)
			mu.Lock()
			defer mu.Unlock()
			if err != nil && firstErr == nil {
				firstErr = err
				return
			}
			units[idx] = unit
			jsMap[path] = js
		}(i, file)
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}

	sorted, err := tsgraph.TopoSort(units)
	if err != nil {
		return nil, err
	}

	var buf bytes.Buffer
	buf.WriteString("var __reflect = (this && this.__reflect) || function (p, c, t) { p.__class__ = c; t ? t.push(c) : t = [c]; p.__types__ = p.__types__ ? t.concat(p.__types__) : t; };\n")
	for _, u := range sorted {
		buf.WriteString(jsMap[u.Path])
		buf.WriteByte('\n')
	}

	if !isRelease {
		return buf.Bytes(), nil
	}

	minRes := api.Transform(buf.String(), api.TransformOptions{
		Loader:            api.LoaderJS,
		Target:            api.ES2017,
		MinifyWhitespace:  true,
		MinifyIdentifiers: true,
		MinifySyntax:      true,
	})
	if len(minRes.Errors) > 0 {
		return nil, fmt.Errorf("minify failed: %s", minRes.Errors[0].Text)
	}
	return minRes.Code, nil
}
```

#### Go 原生 EXML 编译器骨架（`internal/exml/compiler.go`）

```go
package exml

import (
	"encoding/xml"
	"fmt"
	"strings"
)

type ExmlNode struct {
	XMLName  xml.Name
	Attrs    []xml.Attr `xml:",any,attr"`
	Children []ExmlNode `xml:",any"`
}

func CompileSkin(relPath string, data []byte) (string, error) {
	var root ExmlNode
	if err := xml.Unmarshal(data, &root); err != nil {
		return "", fmt.Errorf("EXML 解析失败 %s: %w", relPath, err)
	}

	className := ""
	for _, attr := range root.Attrs {
		if attr.Name.Local == "class" {
			className = attr.Value
		}
	}
	if className == "" {
		s := strings.TrimSuffix(relPath, ".exml")
		className = "skins_" + strings.NewReplacer("/", "_", ".", "_", "-", "_").Replace(s)
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("generateEUI.paths[%q] = window.%s = (function (_super) {\n", relPath, className))
	sb.WriteString(fmt.Sprintf("  __extends(%s, _super);\n", className))
	sb.WriteString(fmt.Sprintf("  function %s() {\n", className))
	sb.WriteString("    var _this = _super.call(this) || this;\n")
	sb.WriteString("    _this.skinParts = [];\n")
	// 递归遍历 root.Children 生成 eui.Image / eui.Label / eui.Group 属性赋值与 states
	sb.WriteString("    return _this;\n")
	sb.WriteString("  }\n")
	sb.WriteString(fmt.Sprintf("  return %s;\n", className))
	sb.WriteString("})(eui.Skin);\n")
	return sb.String(), nil
}
```

## 4. Wails 编辑器事件与状态同步架构

### 4.1 双真相源与三通道隔离

1. **WebView 内高频通道（60fps）**：`UI 面板 ↔ EditorStore ↔ TS 引擎视口`
   - `EditorStore` 是当前打开场景/EXML 的唯一内存编辑态真相源（含选中态、脏标记、`Undo/Redo` 栈）。
   - 拖拽 Gizmo 或 Inspector 滑条时只派发 `preview(patch, source)`（不压撤销栈、不调 Go IPC），松手时再合并为单条 `EditorCommand` 调 `commit()`。
   - **安全隔离**：编辑态视口只跑引擎核心与 Gizmo，不执行用户业务 `Update`；点击“运行预览”再在独立 `<iframe>` 或浏览器窗口加载完整 `game.js`。
2. **控制面低频通道（Wails RPC + Events）**：`EditorStore ↔ Go 后端`
   - 前端用 Wails 自动生成的强类型绑定调用 `OpenProject`、`SaveDocument`、`BuildTarget`。
   - Go 侧通过 `runtime.EventsEmit` 推送外部修改与诊断事件（`editor:external-change`、`exml:rebuilt`、`tsc:diagnostics`）。
3. **数据面二进制流通道（HTTP AssetServer）**：`Go AssetServer → TS 引擎视口`
   - 纹理、音频、GLB、EXML 编译产物全部通过本地 HTTP 二进制流加载（附 `?v=<contentHash>` 穿透缓存），严禁走 Wails JSON IPC。

### 4.2 同步总线与自写防回环骨架

```ts
export type ChangeSource = 'inspector' | 'viewport' | 'undo' | 'external';

export interface PropertyPatch {
    nodeId: string;
    propPath: string;
    prevValue: unknown;
    nextValue: unknown;
}

export interface EditorCommand {
    id: string;
    label: string;
    patches: PropertyPatch[];
}

export class EditorSyncHub {
    private undoStack: EditorCommand[] = [];
    private redoStack: EditorCommand[] = [];

    public preview(patch: PropertyPatch, source: ChangeSource): void {
        if (source !== 'viewport') window.__egretViewport.applyPatch(patch);
        if (source !== 'inspector') window.__editorUIStore.patchNode(patch);
    }

    public commit(cmd: EditorCommand, source: ChangeSource): void {
        for (const p of cmd.patches) this.preview(p, source);
        this.undoStack.push(cmd);
        this.redoStack.length = 0;
        window.__editorUIStore.setDirty(true);
    }

    public undo(): void {
        const cmd = this.undoStack.pop();
        if (!cmd) return;
        for (let i = cmd.patches.length - 1; i >= 0; i--) {
            const p = cmd.patches[i];
            this.preview({ ...p, prevValue: p.nextValue, nextValue: p.prevValue }, 'undo');
        }
        this.redoStack.push(cmd);
    }
}
```

```go
package editor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type EditorService struct {
	ctx        context.Context
	mu         sync.Mutex
	selfWrites map[string]string
}

func (s *EditorService) SaveDocument(absPath string, content string) error {
	sum := sha256.Sum256([]byte(content))
	hash := hex.EncodeToString(sum[:])

	s.mu.Lock()
	s.selfWrites[absPath] = hash
	s.mu.Unlock()

	return os.WriteFile(absPath, []byte(content), 0o644)
}

func (s *EditorService) OnFileChanged(absPath, relPath, kind string) {
	data, err := os.ReadFile(absPath)
	if err != nil {
		return
	}
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])

	s.mu.Lock()
	isSelf := s.selfWrites[absPath] == hash
	if isSelf {
		delete(s.selfWrites, absPath)
	}
	s.mu.Unlock()

	if isSelf {
		return
	}

	runtime.EventsEmit(s.ctx, "editor:external-change", map[string]any{
		"relPath": relPath,
		"kind":    kind,
		"version": hash[:10],
	})
}
```

## 5. TS 引擎视口 2D/3D 拾取与叠加层渲染方案

### 5.1 双层画布隔离

- **底层（WebGL2 / WebGPU Canvas）**：依次渲染 `3D 场景 Pass` → `2D/EUI 舞台 Pass` → **`3D Gizmo Pass`**（清深度缓冲后置顶绘制，且按相机距离动态缩放 `scale = distance * k` 保持屏幕像素恒定）。
- **顶层（透明 Canvas 2D 叠加层）**：绘制 2D OBB 选中框、8 向缩放手柄、旋转柄、锚点十字、**九宫格（`scale9Grid`）4 条虚线**、框选矩形与对齐吸附参考线，确保任意视口缩放倍率下 1px 线条始终锐利。

### 5.2 坐标对齐与拾取管线

- **2D 投影与反算**：节点局部坐标经 `M_view * node.$getConcatenatedMatrix()` 映射到顶层 Canvas 2D 屏幕坐标；拖拽增量经 `(M_view * M_parent)^-1` 映射回父容器局部坐标（若 EUI 节点启用了 `left/right/top/bottom` 约束，同步修改对应约束属性而非直接改 `x/y`）。
- **3D 轴向拖拽**：构造包含拖拽轴且面向相机的虚拟平面，求鼠标射线与平面交点后向轴向量投影取标量增量，避免任意视角下飘移。
- **统一拾取优先级（命中即短路）**：
  1. **Gizmo 手柄**（2D 手柄/九宫格 `<= 8px` 容差，或 3D 射线-胶囊/圆环解析相交）；
  2. **2D / EUI 节点**（显示树顶层倒序 OBB 点测；空白处拖拽触发框选）；
  3. **3D 节点**（世界 AABB 粗筛 + 射线-三角形精测；复杂蒙皮模型可启用 1×1 裁剪视口 GPU ID Picking Pass，O(1) 像素级精准拾取）。

## 6. 场景文件格式、`.meta` 索引与 Go `AssetDB` 缓存

### 6.1 源码与缓存目录分离

- `assets/`（提交 Git）：存放 `.egretscene`、`.exml`、`.glb`、`.png` 及同级 `.meta`。
- `.egret-cache/`（写入 `.gitignore`）：存放 `assetdb.db`（UUID 索引、反向依赖图）和 `imported/<ImportKey[:2]>/<ImportKey>.*` 派生缓存。

### 6.2 `.meta` 与子资产 UUID

场景与材质中一律通过 `{"$uuid": "主UUID"}` 或 `{"$uuid": "主UUID@子键"}` 引用资产，并保留 `resAlias` 字段在构建期自动生成 `default.res.json` 以兼容老 Egret `RES.getRes()`。

```json
{
  "version": 1,
  "uuid": "550e8400-e29b-41d4-a716-446655440000",
  "importer": "gltf",
  "settings": { "scale": 1.0, "optimizeMesh": true, "draco": false },
  "subAssets": {
    "mesh_body": { "type": "mesh", "name": "HeroBody" },
    "mat_armor": { "type": "material", "name": "ArmorPBR" },
    "anim_idle": { "type": "clip", "name": "Idle" }
  }
}
```

### 6.3 扁平化 `.egretscene` 格式

```json
{
  "format": "egret-scene",
  "version": 1,
  "rootIds": ["n_ui_root"],
  "nodes": [
    {
      "id": "n_ui_root",
      "parentId": null,
      "kind": "eui",
      "type": "eui.UILayer",
      "name": "UIRoot",
      "props": { "percentWidth": 100, "percentHeight": 100 }
    },
    {
      "id": "n_3d_viewport",
      "parentId": "n_ui_root",
      "kind": "viewport",
      "type": "egret.SubViewport",
      "name": "HeroPreview3D",
      "props": { "width": 512, "height": 512, "horizontalCenter": 0, "verticalCenter": -40, "msaa": 4 }
    },
    {
      "id": "n_hero_3d",
      "parentId": "n_3d_viewport",
      "kind": "3d",
      "type": "egret3d.Node3D",
      "name": "HeroModel",
      "transform3d": { "pos": [0, 0, 0], "rot": [0, 180, 0], "scale": [1, 1, 1] },
      "components": [
        {
          "type": "egret3d.MeshRenderer",
          "mesh": { "$uuid": "550e8400-e29b-41d4-a716-446655440000@mesh_body" },
          "material": { "$uuid": "550e8400-e29b-41d4-a716-446655440000@mat_armor" }
        }
      ]
    },
    {
      "id": "n_start_btn",
      "parentId": "n_ui_root",
      "kind": "eui",
      "prefab": { "$uuid": "a1b2c3d4-0000-4000-8000-000000000001" },
      "overrides": { "name": "BtnStart", "bottom": 80, "horizontalCenter": 0, "label": "开始游戏" }
    }
  ]
}
```

### 6.4 增量缓存键与 `AssetDB` 核心逻辑

缓存命中完全由确定性内容寻址键决定：

```text
ImportKey = SHA256(ContentHash | MetaSettingsJSON | ImporterVersion | TargetPlatform)
```

- **缓存命中**：`.egret-cache/imported/<key[:2]>/<key>.<ext>` 存在即零拷贝复用。
- **自动识别移动/重命名**：`fsnotify` 在 150ms 防抖窗口内捕获 `Remove + Create` 且 `ContentHash` 一致时，自动迁移 `.meta` 与 UUID 索引，不断引用也不重跑压缩。
- **团队远程缓存扩展**：因 `ImportKey` 纯内容寻址，后续可直接对接内网 NAS / 对象存储实现团队共享构建缓存。

## 7. 分阶段实施路线图

1. **Phase 1：Go CLI 工具链先行（接管现有 Egret 5.4.2 项目）**
   - 完成 `egret-go` 单二进制 CLI：`esbuild` 单文件增量缓存 + 拓扑排序 + `__reflect` 注入 + Go 原生 EXML 编译器 + 本地 HTTP/WebSocket 热更服 + H5/微信小游戏发布适配器。
2. **Phase 2：Wails 桌面编辑器与 `AssetDB` 闭环**
   - 搭建 Wails（Go 后端 + WebView）壳子，落地 `EditorSyncHub`、`AssetDB`（`.meta` UUID 索引 + 增量缓存 + 并行合图/ASTC 压缩）以及 2D/EUI 可视化视口（OBB、九宫格、对齐吸附）。
3. **Phase 3：运行时 RHI 统一与 3D 一体化**
   - 抽离 WebGL2 `RenderDevice` 与 `Batcher2D` (`2DRenderPass`)；3D 初期可先通过共享 WebGL2 上下文接入 Three.js 快速支撑业务，同时补齐 `SubViewport` 与 3D Gizmo，后续按业务深度逐步演进为完全自研的 glTF 2.0 `3DRenderPass` 与 WebGPU 后端。
