# 第三方组件声明

本项目自带以下第三方组件，无需联网或执行 `npm install` 即可使用。除该组件外，项目其余代码为本项目原创；浏览器运行时与 Node.js 由用户环境提供。

## SoundTouchJS AudioWorklet

| 项目 | 内容 |
| --- | --- |
| npm 包 | `@soundtouchjs/audio-worklet` |
| 版本 | 2.1.1 |
| 用途 | 实时变调（pitch shifting）AudioWorklet 处理器与节点封装 |
| 上游项目 | [SoundTouchJS](https://github.com/cutterbl/SoundTouchJS)（`@soundtouchjs` monorepo） |
| 版权 | Copyright (c) Steve 'Cutter' Blades；SoundTouch 算法及部分衍生代码另见上游仓库中的声明 |
| 许可证 | [Mozilla Public License 2.0（MPL-2.0）](https://www.mozilla.org/en-US/MPL/2.0/) |

### 随项目分发的文件

以下文件位于 `public/vendor/soundtouch/`，来自上述 npm 包，**未作修改**：

- `SoundTouchNode.js`、`SoundTouchNode.js.map`
- `constants.js`、`constants.js.map`
- `soundtouch-processor.js`、`soundtouch-processor.js.map`
- `README.md`
- `LICENSE`（上游包的许可证说明）

MPL-2.0 是文件级弱著佐权许可证：上述受 MPL 覆盖文件的源代码已随本项目一并提供。如需获取对应源码，可使用同版本 npm 包（`npm pack @soundtouchjs/audio-worklet@2.1.1`）或访问上游仓库。项目其余原创文件不受 MPL-2.0 约束。MPL-2.0 全文可从上面的 Mozilla 链接获取。

### 变更说明

本项目未修改上述上游文件。应用层在运行时加载其预打包处理器 `soundtouch-processor.js`，并通过 `SoundTouchNode` 提供的 `pitchSemitones` 参数实现变调。
