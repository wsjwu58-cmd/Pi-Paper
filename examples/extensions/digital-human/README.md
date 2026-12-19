# 数字人播报

1. 打开项目，在插件市场的「代码扩展」中选择「本项目」→「导入代码扩展 (.ts / 目录)」→「目录」，选择整个 `digital-human` 文件夹。也可以将它复制到项目的 `.vibepaper/extensions/digital-human/`。
2. 点击「热重载」，检查源码和包内容。信任后代码能以本机用户权限读写文件和访问网络。确认来源后再信任，修改代码后请重新审阅并热重载。
3. 启动自己的 MuseTalk、LivePortrait 或 ComfyUI HTTP 桥接服务，默认地址为 `http://127.0.0.1:7860`。下方协议由桥接服务实现，包内不含模型或服务。图片、音频和台词会发送到所填地址，请只使用可信服务。
4. 请 Agent「创建数字人播报流程，台词是大家好」，在图片节点放入已获授权的人像。也可手动添加「数字人播报」，连接图片和文本或音频。选择引擎、地址、音色和动作幅度，点击「执行节点」。有配音时优先使用配音。成功后可在视频节点预览 MP4。
5. 选中相关节点，运行「生成数字人口播简报」。撤销信任或移除包后，已导入的成片仍保存在项目素材中。

## 桥接协议

请求均为 JSON POST，Base64 不带 data URL 前缀。

- `/tts` 仅在没有配音时调用。接收 `text`、`voiceId`，返回音频字节（标明音频类型）或 `{"audioBase64":"…","audioMimeType":"audio/wav"}`。
- `/render` 接收 `engine`（`local-musetalk`、`local-liveportrait` 或 `local-comfyui`）、`motionScale`、`voiceId`、`script`、`avatarMimeType`、`avatarBase64`、`audioMimeType`、`audioBase64`。返回完整的 `video/mp4` 字节或 `{"videoBase64":"…"}`。
