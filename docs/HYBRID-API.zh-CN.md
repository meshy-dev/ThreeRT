# Three.js r187 与原生混合渲染

[夜航 04](../webgpu/sample/nightline.ts) 只导入 `three/webgpu`、`three/tsl` 和 Three 官方扩展。渲染器使用两个附件输出主颜色和视空间法线，后处理读取主颜色做泛光。构建时替换入口的 `WebGPURenderer` 导出，应用源码、Three.js 和渲染器原型都保持原样。

![夜航 04 的原生混合画面。车窗和灯环映在站台上。](images/hybrid-nightline.jpg)

[星潮鲸与 r187 回归记录](HYBRID-PATHS.zh-CN.md) 包含实机对照、材质覆盖、光路上限、时间和传输开销。

## 在本机运行

在仓库根目录使用 Node 24 和[桌面原生构建环境](../webgpu/HYBRID.md)。以下命令会生成 Windows 程序和四帧的 `compatibility.html`。

```powershell
node cli/threert.ts build webgpu/sample/nightline.ts --renderer hybrid --quality balanced --reflection-samples 4 --ray-sampling sobol --render-scale 1 --out out/nightline --analyze-frames 4
.\out\nightline\threert-hybrid.exe --window --size 1280x720
```

按空格暂停，F6 切换光栅和光追。1、2、3 选择全景、车头和站台，4 恢复巡览。L 切换车厢灯，N 切换法线。场景按帧推进，480 帧一轮。截图使用质量档、6 个反射样本和 1920 × 1080 分辨率。性能测试另用平衡档。

## 选择主视图

```ts
import { RenderPipeline } from "three/webgpu";
import { pass, mrt, normalView, output } from "three/tsl";

const beauty = pass(scene, camera);
beauty.setMRT(mrt({ output, normal: normalView }));
const color = beauty.getTextureNode("output");
const normals = beauty.getTextureNode("normal");
const pipeline = new RenderPipeline(renderer, color);
await beauty.compileAsync(renderer);
renderer.setAnimationLoop(() => pipeline.render());
```

[RenderPipeline](https://threejs.org/docs/pages/RenderPipeline.html) 负责呈现。先配置 [PassNode](https://threejs.org/docs/pages/PassNode.html) 的附件和纹理节点，再编译。应用可以自由使用法线等附件参与后处理。夜航把法线用作可随时切换的检查画面。

| 应用调用 | 混合路径的选择 |
| --- | --- |
| `renderer.render(scene, camera)` 画到主画布 | 可用时直接启用 |
| 最终屏幕四边形引用唯一的当前帧彩色 `PassNode` 或它的 `output` | 在该次呈现内识别，首帧可以生效 |
| 手动将场景绘制到全尺寸 HDR 纹理再采样显示 | 首次成功展示后记住该目标、场景和相机，下次匹配的绘制可以生效。仅考虑带深度缓冲的主颜色纹理。支持 `QuadMesh` 的 `fragmentNode`、`outputNode`、`colorNode` 和普通基础材质的 `map`。命名为 `output` 的附件可以排在第二位 |
| 前景与主视图合成 | 识别 `mix(bg, fg, fg.a)` 和预乘形式 `fg + bg * (1 - fg.a)`。颜色和透明度必须来自同一次采样。独立遮罩、叠加和转场仍需明确主视图 |
| 同时合成多个场景、只读深度或历史、输入藏在任意 TSL 闭包中 | 无法唯一判断时保留原有绘制。给明确的目标设置 `target.texture.userData.threeRTMainView = true`，给辅助目标设为 `false`，也可以直接调用 `createHybridPass` |
| 主视图有多个颜色附件 | 目标和 MRT 图都要有 `output`。Three 写各附件，光追参与主颜色。单颜色重建器会跳过，`reconstructionFallback` 为 `"multiple-render-targets"`。没有可用的前帧颜色时，屏幕复用也会受限 |
| 数组相机、局部视口、裁剪、立方体面、反向或对数深度、覆盖材质、自定义绘制钩子 | 保留普通绘制。已进入混合通道的视图可从 `stats.rasterReason` 查原因 |

[识别代码](../packages/three/src/hybrid-views.ts) 只遍历公开节点关系，按根节点和版本缓存。它不会执行未知的 TSL 闭包来猜输入。手动画到同一纹理的多个相机或多次叠加最好显式指定。

手动目标尺寸改变、裁剪、切到另一个 mip 或立方体面、提交抛错时，之前判断的主视图不再适用。材质切换贴图时读取当前绑定。更新节点图后照常设置 `material.needsUpdate` 或 `pipeline.needsUpdate`。法线预绘制会暂时屏蔽场景和对象的常规绘制回调，结束时还原回调、背景、清屏标志和输出状态。影响光追场景的变换和参数应在调用 `render` 前更新，在相机绘制回调里才做的改动可能到下一帧才进入光追。

通过 `enableHybridRayTracing` 安装后，可以读取返回句柄的 `viewFailure`。如果自定义节点在枚举子节点或读取纹理时抛错，这里会记录出错阶段和一行原因。原有的 Three.js 绘制仍会执行。下一次分析全屏合成时，旧错误会清除。没有错误也可能因为存在多个候选视图而保留光栅结果。

## 材质和投影

[NodeMaterial](https://threejs.org/docs/pages/NodeMaterial.html) 的相机绘制仍由 Three 执行。光追命中别处时可能没有片元导数、屏幕邻居或应用自定义的渲染上下文，所以要单独核对阴影和镜面。

[相机反射输入](HYBRID-RADIANCE.zh-CN.md#逐像素反射输入)和二次命中着色分别记录。开启 `diagnostics` 时，可以在 `pass.diagnostics.draws` 的接收面记录中查看 `reflectionInput`，并用 `hitModel` 核对该物体出现在别处倒影里时的着色方式。

| `reflectionInput` | 相机反射使用的输入 |
| --- | --- |
| `surface` | 逐像素解析贴图和受支持的节点 |
| `scalar` | 几何法线与标量粗糙度 |
| `zero` | 已知基础层粗糙度为 1 且无有效清漆。自适应模式可以跳过额外反射 |
| `fallback` | 自定义材质、回调或设备限制使预绘制无法安全复现，保留标量采样 |
| `none` | 该材质由应用片元、局部输出钩子或自有环境控制，或不接受额外反射 |

`outputNode` 仍参与相机输出合成。`fragmentNode` 接管整个片元流程。`scene.environmentNode` 优先于 `scene.environment`。默认材质 uniform 上的 `onRenderUpdate` 和 `onFrameUpdate` 由 Three 执行，二次命中读取最近发布的值，诊断会提示近似。仅在相机回调里修改的值可能滞后一帧，离屏时可能一直保持上次的值。需要同帧一致时，先更新 uniform 再调用 `render`。自定义节点中隐藏的副作用无法全部静态识别。

| 接口 | 支持范围和边界 |
| --- | --- |
| `MeshPhongMaterial`、`MeshPhongNodeMaterial` | 支持高光颜色、光泽度和 `specularMap`，支持节点版本的 `specularNode`、`shininessNode`。传统环境贴图组合会提示近似 |
| `MeshToonMaterial`、`MeshToonNodeMaterial` | 按有符号光照角度取 `gradientMap` 红通道。没有渐变图时用硬边替代依赖 `fwidth` 的过渡 |
| `MeshMatcapMaterial`、`MeshMatcapNodeMaterial` | 用二次命中的视线和法线重建 `matcap` 坐标。没有贴图时使用灰度渐变 |
| `MeshNormalMaterial`、`MeshNormalNodeMaterial` | 按命中法线和二次观察方向编码颜色。镜面转向时重新求值 |
| `ShadowMaterial`、`ShadowNodeMaterial` | 按投影灯可见度生成阴影遮罩，未遮挡的部分让背景透过。透明层合成是近似 |
| `wireframe`、`alphaHash`、`alphaToCoverage` | 以光线覆盖的范围估算边宽、哈希尺度和覆盖率。主视图沿用 Three 的采样和裁剪规则 |
| `outputNode`、`fragmentNode` | 可编译的 `output` 表达式在受光后计算。片元和颜色等节点的 TSL `Discard` 可拒绝当前命中。依赖帧缓冲和导数的辅助函数会提示缺少输入 |
| `MeshSSSNodeMaterial` | `thicknessColorNode` 启用逐灯背光项，支持其余 5 个散射控制。与透射用的 `thicknessNode` 分开 |
| `maskShadowNode`、`castShadowNode` | 只改变投影。阴影遮罩优先于 `maskNode`。`discard` 可以拒绝候选命中。彩色透影需要 `renderer.shadowMap.transmitted = true`。`colorNode` 替换相机贴图后，投影仍计入 `map.a × colorNode.a × castShadowNode.a` |
| `receivedShadowNode` | 相机着色中按灯调用接收回调。任意回调不会自动在二次命中点再跑一遍 |
| `receivedShadowPositionNode` | 世界坐标，改变接收面的直接阴影起点。用到时才增加预通道附件 |
| `castShadowPositionNode` | 局部坐标。投影几何单独进入阴影查询，镜面和 AO 保留原形。按不同材质的顶点程序拆分位置缓冲和加速结构。支持普通骨骼、morph、实例矩阵和可计算的局部变形，资源消耗取决于分组数和顶点数 |
| `lights([...])` | 二次命中可读独立的方向光、`SunLight`、点光、聚光灯、环境光、半球光和矩形面光源列表，支持空列表。矩形灯使用单面投影立体角近似。主视图直接阴影仍限 3 盏 |
| 注册灯光和材质过滤 | 支持 `LightProbe` 和能归结为辐照度累加或直接光颜色、方向的 `AnalyticLightNode`。支持只过滤场景灯列表后交给继承光照模型的 `setupLighting`。自定义阴影、额外上下文、任意光照方程可能降级 |
| TSL 数据和离屏图集 | [材质输入和边界](HYBRID-MATERIALS.zh-CN.md#混合命中的数据和导数) 介绍 `uniformArray`、只读存储缓冲、独立的渲染目标以及表面导数的适用范围 |
| `backdropNode`、`backdropAlphaNode` | 在受支持的命中着色里混合漫反射分量，保留独立的镜面分量 |
| `contextNode`、`mrtNode` | 保留相机上下文和额外附件。无法在射线上重放的自定义输出和材质上下文可能降级 |
| `geometryNode`、`vertexNode`、`depthNode` | 相机仍可显示。通用任意几何、裁剪空间和深度程序缺少可供加速结构使用的三角形描述。可表达为局部变形的情况优先用 `positionNode` |

投影和预绘制会把隐式 `materialReference` 绑定到原材质，显式指定的源材质保持不变。r187 的投影适配会在当前渲染器实例上包装 `_getShadowNodes`。最后一个使用方释放后恢复，升级 Three.js 时要复查这个内部接口和[投影测试](../webgpu/sample/shadow-api-test.ts)。

场景光照与主视图的投影灯分开收集。反射和间接光会读取普通方向光、点光、聚光灯、环境光和半球光，包括不投影和超过三盏的情况。`lights([])` 明确关闭场景灯光。每条射线的直接光开销会随参与的光源数量增加。

投影物按每盏灯的 `light.shadow.camera.layers` 过滤。与 Three r187 一致，阴影相机没有开启第 1 至 31 层时沿用当前视图的图层。只有阴影相机能看到的 `castShadow` 网格会标为 `role: "shadow"`，只参与相应灯光的投影，不进入反射或环境遮蔽。仍需保证它自身及祖先的 `visible` 为真。主视图、二次命中和体积照明共用三种阴影图层组合，灯光可以复用同一组合。超过上限时保留 Three 绘制，`stats.rasterReason` 为 `"shadow-layers"`。可用[逐灯投影测试](../webgpu/sample/shadow-layers-test.ts)验证透明裁剪、图层切换及镜中的受光。

[GPU 粒子与体积](HYBRID-VFX.zh-CN.md) 介绍 `--effects marked|world`、`HybridOptions.effects`、`secondaryDistance` 和每批次上传统计，并提供镜面、软粒子、三维纹理与重复几何的验证方法。

更多材质、透明层、光栅特效和逐对象提示见[材质与特效兼容性](HYBRID-MATERIALS.zh-CN.md)。兼容性报告只覆盖所采样的状态，零提示不能证明全部材质逐像素等价。

开启 `setDiagnostics("report")` 后，在 `diagnostics.draws[].issues[].needs` 查看灯光初始化、更新和材质绑定的失败原因。注册灯光的初始化或更新、材质的灯光选择如果临时抛错，下次收集场景时会重试。成功后，新报告会清除对应错误。对无法表达的节点结构，仍会沿用已有判断，直到相关输入发生变化。

## 运动历史与动态几何

[流光蝶与运动回归](HYBRID-MOTION.zh-CN.md) 覆盖 `SkinnedMesh`、`morphTargetInfluences` 和 `InstancedMesh.setMorphAt`。继续通过 Three 的 API 更新姿态和材质。切镜或整体替换关卡后，可用混合通道或渲染器接入句柄的 `resetHistory()` 主动清空历史。

- `historyFrames` 反映视图的积累进度。单个像素或实例仍会独立拒绝历史。`movingInstances` 和 `motionUploadBytes` 只统计刚体变换及运动表，GPU 里的逐顶点位移另算。
- `reflectionHistory` 表示本帧能否尝试读取旧的主视图颜色。使用 `screen-first` 或 `hit-reuse` 时，`reflectionHistoryReason` 可能是 `history-reset`、`missing-color`、`medium` 或 `previous-medium`。没有阻止原因或没有请求颜色复用时为 `null`。硬件反射和时域降噪可以继续工作。
- `deformedVertices` 和 `deformationUploadBytes` 记录 GPU 变形顶点数及该通道的写入量。`preparedVertexBytes` 反映 CPU 准备的几何数据。`blasBuilds` 是本帧底层加速结构的构建次数。

## 预编译、预热和首次绘制

沿用 [Renderer.compileAsync](https://threejs.org/docs/pages/Renderer.html) 的初始化、重载、进度和异常。进度事件来自 Three，不计后续光追工作。传入另外的 `targetScene` 时保留原有编译语义。已有应用无需专门调用预编译，缺少可复用结果时仍会按需创建管线。

1. `await renderer.compileAsync(scene, camera)` 或 `await scenePass.compileAsync(renderer)` 完成 Three 的准备，再按材质布局准备光追、粒子放置、顶点变形和三角形法线计算管线。预览阶段无需上传顶点或重建加速结构。直接管理低层通道时使用 `await pass.compileAsync(scene, camera)`，可绑定普通离屏目标。
2. 光追预编译不提交隐藏绘制，不推进运动和时域历史，不构建场景加速结构。它复用材质程序，保留当前变体、至多三个最近用过的变体和一个待用变体。第一次命中已准备变体时 `stats.pipelineSource` 为 `"compileAsync"`，重复使用为 `"cache"`，临时创建为 `"render"`，未执行为 `null`。
3. 原生宿主是加载 JS 并提供 WebGPU 接口的可执行程序，例如 Windows 上的 `threert-hybrid.exe`。它将设备级异步渲染和计算管线创建排入页级工作线程。JS 线程仍要整理场景、构造着色器模块和处理回调。首帧仍可能发生纹理上传、加速结构构建和新的光栅管线创建。
4. `--prewarm` 是独立选项，会在相机首次真实绘制时，用零顶点提交提前触发符合条件的材质构建。延迟出现的资源和新变体仍可能卡顿。预热无法补足缺少的着色输入。

原生打包应用在交互窗口中通过 `renderer.setAnimationLoop` 连续绘制时，可以边显示光栅画面边编译。循环已经运行时，入口适配器的 `renderer.compileAsync` 会等 Three 准备好，再由实际绘制触发附加光追编译。这样可跳过加载过程中只出现过一次的临时材质组合。需要在加载阶段同时等光追准备好时可启用 `--prewarm`。循环开始前、单次绘制、离屏抓帧和直接调用库的 `pass.compileAsync` 仍等待光追准备完成。

首次绘制需要的光追管线会立即开始准备。已有可用管线后，若接连出现新材质，会等变体连续两个主视图绘制间隔保持相同再提交编译，最多等四个间隔。这个上限只约束合并请求的等待时间。

如果只有新材质缺少已编译的着色程序，且资源布局和全局程序兼容，主画面仍绘制对应网格，二次光线暂时跳过它们。`stats.pendingMeshes` 和 `stats.pendingPrograms` 记录受影响的网格数和程序数。若这些网格在编译完成前离开视野，当前管线能覆盖仍在使用的全部材质和透明裁切逻辑时，光追会继续运行，这两个计数归零。

没有兼容管线时，整帧使用光栅并报告 `pipeline-compiling`。编译失败时报告 `pipeline-error`，可显式调用 `compileAsync` 重试。

## 实测方法

Windows x64，NVIDIA GeForce RTX 5070 Laptop GPU，Vulkan，wgpu 31。以下都是本机离屏测量，不含持续录屏和图片编码。

### 夜航 04

平衡档，1280 × 720，640 × 360 光线网格，4 个反射样本，Sobol，时域滤波，两种模式均包含泛光和法线附件。基线用 Three 的阴影贴图。两个进程组交换次序，每组分别跑普通版和插桩版。每个进程略过 40 帧，统计随后完整 480 帧。每种模式的普通版共 960 帧。

| 普通版 | 两次首帧耗时 | 稳定帧 P50 | 稳定帧 P95 |
| --- | ---: | ---: | ---: |
| Three 光栅 | 124.19 / 115.61 ms | 5.74 ms | 9.02 ms |
| 混合渲染 | 232.13 / 233.53 ms | 10.65 ms | 15.65 ms |

首帧从动画回调开始计时，前面等待的 `compileAsync` 另计。每帧结束等待 GPU 空闲，不能直接换算窗口帧率。

混合插桩帧的中位数为 11.22 ms。批量参数读取约 0.153 ms，其中光追输入读取约 0.009 ms。包含调用与校验的较宽口径约 0.367 ms，逐帧占比中位数 3.22%。这两个口径有重叠。光追场景整理中位数 1.10 ms，帧尾等待 GPU 空闲 4.55 ms。等待只包含未能与 CPU 重叠的尾段。用这些数定位问题时应保留场景、画质与统计方式。

```powershell
node tools/profile-hybrid-cpu.ts --app out/nightline --size 1280x720 --warmup 40 --frames 480 --require-rt
```

### 编译调用

[编译夹具](../webgpu/sample/compile-api-test.ts) 单独运行，641 × 401，两个网格，其中一个有六组。新旧机器码使用同一份应用和宿主 JS，各运行七次，交替先后次序。下表取中位数。前两项只记录光追的四次 `device.createComputePipelineAsync` 调用，包括主查询、解析、重投影和累积。

| 中位数 | 原宿主在调用内编译 | 当前宿主在工作线程编译 |
| --- | ---: | ---: |
| 四次调用返回前合计 | 640.761 ms | 0.073 ms |
| 其中最慢的一次 | 548.015 ms | 0.043 ms |
| 首次提交至四条管线就绪 | 641.07 ms | 643.25 ms |
| `renderer.compile` 总等待，含初始化 | 683.29 ms | 685.92 ms |
| 编译后首次 `render` 的 CPU 调用 | 48.72 ms | 48.25 ms |

异步调用会快速归还 JS 线程。当前测试中，等待编译就绪的总时间近似不变。直接等待 Promise 的启动流程仍要等到编译完成。上表和夜航的帧耗时来自不同工作负载，不能相加。

```powershell
node tools/build.ts --renderer hybrid
node tools/profile-hybrid-compile.ts --out out/hybrid --trials 7
# 有旧宿主时可传 --baseline 指向它所在的目录，工具为两组加载同一个 runtime.js
```

## 升级 Three.js 时如何检查

先检查 [Three.js 渲染器接口](../packages/three/src/three-compat.ts)和 [WGSL 构建器接口](../packages/three/src/tsl-compat.ts)。[场景收集](../packages/three/src/hybrid-gather.ts)与 [GPU 绘制](../packages/three/src/hybrid-pass.ts)共用同一套材质判断。预编译会跳过当前无法光追的视图，例如分屏视口。它不会提交实例或推进运动历史。

构建原生混合宿主后，运行 `npm run check:hybrid:parity`。也可指定 `npm run check:hybrid:parity -- --out out/hybrid --browser msedge`。需要本机已安装对应的 Chromium 浏览器并能使用 WebGPU。工具在浏览器中运行原版 Three，在原生端运行同一入口的光栅模式，核对相机绘制、MRT、Bloom、全屏拷贝、尺寸与裁剪变化、4 倍多重采样、分屏及自定义绘制回调、透明精灵，还会比对回调次数和小矩形像素读回。两端截图和误差记录在输出目录的 `test/parity`。这项检查不评价光追质量。

光追另用 `npm run check:hybrid -- --require-rt`。其中[材质与灯光测试](../webgpu/sample/render-alignment-test.ts)把输入放在相机背后，通过镜中像素检查计算写入、图集重绘、独立透明遮罩、实例数变化和受光结果。[后处理测试](../webgpu/sample/pass-node-test.ts)检查主颜色变化时法线附件和前景的像素是否保持一致。

- [节点材质清单](../packages/three/test/hybrid-models.test.ts) 逐类检查 `three/webgpu` 的 17 个节点材质导出，合并同名槽位后共 61 个。相对物理材质多出的 16 个字段中，8 个为 Phong 和 SSS 输入，另外 8 个涉及线条、粒子与体积。后者在对应的绘制类型和节点上下文中分别检查，另见[粒子与特效用例](../packages/three/test/hybrid-vfx.test.ts)。检查字段存在、走哪条渲染路径和验证像素效果是三项独立检查。
- `npm test` 包含 [API 清单和行为用例](../packages/three/test/hybrid-api.test.ts)。它核对 `REVISION`、6 个类的公开原型成员、方法的 `length` 与属性的读写方式，以及 `MeshPhysicalNodeMaterial` 实例上全部 45 个以 `Node` 结尾的字段。35 个用简单节点测试编译，另 10 个按位置、光照、上下文与 MRT、相机专用接口分别检查。清单不能识别所有签名和视觉语义的变化。
- `npm run typecheck` 检查集成路径。`node tools/npm-pack.ts` 验证打包后安装、声明和导出。
- 纯 WebGPU 路径先用 `node tools/build.ts --renderer webgpu` 构建，再用 `node tools/check-webgpu-gate.ts --render` 验证异步管线、错误隔离和双附件回退。现有 macOS 和 Linux CI 会执行这个入口。找不到 GPU 适配器时会跳过绘制检查，CPU 端的 API 清单仍会运行。
- 在已构建的支持光追的 Windows 主机上运行 `node tools/check-hybrid.ts --require-rt --window --dx12`。检查包括[主视图和多目标输出](../webgpu/sample/pass-node-test.ts)、[投影与局部光照](../webgpu/sample/shadow-api-test.ts)、[透明度组合](../webgpu/sample/node-coverage-test.ts)、[编译状态](../webgpu/sample/compile-api-test.ts)和[异步管线错误隔离](../webgpu/sample/pipeline-api-test.ts)。DX12 路径验证光栅回退，硬件光追由 Vulkan 验证。
- 夜航第 20 帧的法线输出在两种模式下逐像素一致。对双附件视图强制请求 FSR 和约 2/3 渲染比例后，仍保留原始分辨率和光追，主颜色与未请求 FSR 时一致。641 × 401 的小场景里，自动识别与显式标记的光追主视图输出一致，摄像机背后发光物的镜面倒影能进入 `output`，法线附件保持原样。投影、接收起点与等量真实位移的参考画面也一致。
- [窗口循环](../webgpu/sample/src/window.rs)允许应用在编译和加载期间请求空动画帧，仅在真正获取画布纹理时申请交换链图像。回归用例会在 12 次动画回调内只画 2 次，另测启动时只绘制一次的入口。
- 运行打包后的程序检查窗口和光栅回退，可用 `node tools/check-hybrid.ts --app out/nightline --window --require-rt --frames 6`。本机第 6 帧禁用硬件查询后的画面与手动选择光栅逐像素一致。

## 五个入口的逐帧回归

本次共检查 2,166 帧，采样中没有整个主视图回退。表中绘制数取每个入口最后一帧。重现时用 `--analyze-frames` 传入相应帧数。雨街使用本地项目的固定路线入口、性能档、1 个反射样本和 `--prewarm`，其余四个示例都在仓库里，使用夜航命令的平衡档设置。

| 入口 | 帧数 | 已覆盖绘制 | 部分近似 | 独立合成 |
| --- | ---: | ---: | ---: | ---: |
| [夜航 04](../webgpu/sample/nightline.ts) | 480 | 369 | 0 | 0 |
| [光谱花冠](../webgpu/sample/spectral-bloom.ts) | 720 | 224 | 0 | 0 |
| [潮汐庭院](../webgpu/sample/tide-garden.ts) | 402 | 358 | 73 | 0 |
| 雨街固定路线 | 264 | 1,192 | 0 | 8 |
| [Orbit 07](../webgpu/sample/material-lab.ts) | 300 | 263 | 0 | 0 |

潮汐庭院的 73 个近似绘制包括 69 个特效和 4 个透明混合绘制。雨街有 254 个末帧绘制使用打包贴图，缩小的纹理仍会计入覆盖。全程另外出现过 12 条到末帧已经消失的提示。动态场景应检查时间线和实际成像。
