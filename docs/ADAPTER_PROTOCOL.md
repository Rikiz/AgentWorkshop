# Adapter 协议

内置 Adapter 通过 TypeScript 契约提供 list、create、resume、send、interrupt 和 close。能力由具体发行版本声明。适配器发送结构化事件。Session Manager 持久化后发布。

外部 Adapter 的设计目标是本机批准的进程经 stdio JSON Lines 握手。协议版本、请求 ID、错误码、事件序号、Session 所有权与 Capability 独立于第三方 API。进程接受参数数组，使用绝对路径与明确的环境传入策略。Manifest 只声明执行路径与已实现的协议。兼容性测试通过前，注册仅用于发现。

事件支持源事件幂等键。无法确认原生投递结果时标记为未知。WebSocket 使用工作台持久化游标重放。

## 外部进程协议 v1

设置 `WORKSHOP_ADAPTER_MANIFEST` 为使用者审阅过的 JSON 文件绝对路径。发现阶段只读 Manifest。首次执行该 Adapter 操作时才启动进程。

```json
{
  "version": 1,
  "adapters": [
    {
      "id": "external-example",
      "name": "Example CLI",
      "command": "/absolute/path/to/your-adapter",
      "args": [],
      "env": []
    }
  ]
}
```

`command` 是实现下面接口的可执行程序。普通 CLI 可以通过用户提供的包装程序接入。子进程获得 PATH、HOME、LANG 和明确列在 env 中的变量，协议消息里不传凭据。stdout 用于协议，一行一个 UTF-8 JSON 字符串。stderr 丢弃。

| 请求方法 | params | result |
| --- | --- | --- |
| initialize | protocol=1 | protocol=1、version |
| session/list | 无 | NativeSession 数组 |
| session/create | cwd、title | NativeSession |
| session/resume | nativeId | 对象 |
| turn/start | nativeId、streamId、text | 对象，用来确认接收 |
| turn/interrupt | nativeId、streamId | 对象，用来确认接收 |

请求带数值 id。响应返回该 id 及 result 或 error。NativeSession 提供 nativeId、title、绝对 cwd。进程可以在 turn/start 回复前开始发送通知。主题 event 的 params 提供 streamId、可选去重 key 和 event。可发送 text（text、可选 mode=delta/final）、tool、turn（state=completed/interrupted/failed/unknown）。每一次工作必须通过 turn 终态结束。协议不透传原始错误、推理和工具结果。
