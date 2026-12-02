import { expect, it } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../apps/server/src/native/codex.ts";
import { OpenCodeV2Adapter } from "../apps/server/src/native/opencode-v2.ts";
import { ExternalAdapter } from "../apps/server/src/native/external.ts";
import type { AdapterEvent, Harness } from "../packages/contracts/src/index.ts";

async function fixture(source: string) {
  const directory = await mkdtemp(join(tmpdir(), "workshop-contract-"));
  const file = join(directory, "adapter");
  await writeFile(file, "#!/usr/bin/env node\n" + source, { mode: 0o700 });
  return { directory, file, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

function harness(id: string): Harness {
  return { id, name: id, version: "fixture", status: "available", capabilities: ["list", "create", "resume", "stream", "interrupt"] };
}

it("maps Codex App Server text and exact terminal status, filtering off-turn and reasoning items", async () => {
  const mock = await fixture(`
const assert = require("node:assert/strict");
const line = require("node:readline").createInterface({input:process.stdin});
const send = value => console.log(JSON.stringify(value));
const notify = (method, props) => send({method,params:{threadId:"fixture",...props}});
let turns = 0;
line.on("line", raw => {
  const {id, method, params} = JSON.parse(raw);
  const thread = {id:"fixture",cwd:process.cwd(),name:"Fixture"};
  const response = result => send({id,result});
  if (method === "initialize") return response({});
  if (method === "thread/list") return response({data:[thread],nextCursor:null});
  if (method === "thread/start") {
    assert.equal(params.sandbox,"read-only");
    return response({thread});
  }
  if (method === "turn/start") {
    assert.equal(params.model,"fixture-model");
    assert.equal(params.sandboxPolicy.type,"readOnly");
    if (turns++ > 0) {
      assert.equal(params.input[0].text,"retry");
      response({turn:{id:"second"}});
      notify("turn/completed",{turn:{id:"second",status:"failed",error:{
        message: JSON.stringify({error:{code:"model_not_found",message:"hidden provider details"}}),
      }}});
      return;
    }
    assert.equal(params.input[0].text,"query");
    notify("item/agentMessage/delta",{turnId:"previous",delta:"stale"});
    notify("item/reasoning/textDelta",{turnId:"turn",delta:"private"});
    notify("item/agentMessage/delta",{turnId:"turn",delta:"hi"});
    response({turn:{id:"turn"}});
    notify("item/completed",{turnId:"turn",item:{id:"reply",type:"agentMessage",text:"hi"}});
    notify("turn/completed",{turn:{id:"turn",status:"completed"}});
  }
});
`);
  const adapter = new CodexAdapter(harness("codex"), mock.file, mock.directory, { ...process.env, WORKSHOP_CODEX_MODEL: "fixture-model" });
  try {
    expect(await adapter.list()).toHaveLength(1);
    const session = await adapter.create({ cwd: mock.directory, title: "Fixture" });
    const seen: AdapterEvent[] = [];
    await adapter.send(session, "query", value => seen.push(value));
    await expect.poll(() => seen.map(value => value.kind)).toEqual(["text", "text", "turn"]);
    expect(seen[0]).toEqual({ kind: "text", text: "hi", mode: "delta" });
    expect(seen[2]).toMatchObject({ state: "completed" });
    await adapter.send(session, "retry", value => seen.push(value));
    await expect.poll(() => seen.at(-1)).toMatchObject({
      kind: "turn", state: "failed", text: expect.stringContaining("当前 Codex 接口拒绝了所选模型"),
    });
    expect(seen.at(-1)?.text).not.toContain("hidden provider details");
  } finally {
    await adapter.close();
    await mock.cleanup();
  }
});

it("authenticates to OpenCode v2, correlates the admitted inbox item and reads SSE", async () => {
  const mock = await fixture(`
const assert = require("node:assert/strict");
const http = require("node:http");
let stream;
const emit = (type,data) => {
  const packet = Buffer.from("data: "+JSON.stringify({type,id:type,data})+"\\r\\n\\r\\n");
  const offset = packet.indexOf(Buffer.from("你好"));
  if (offset === -1) stream.write(packet);
  else { stream.write(packet.subarray(0,offset+1)); stream.write(packet.subarray(offset+1)); }
};
const session = {id:"fixture", title:"Fixture", location:{directory:process.cwd()}};
const server = http.createServer(async (req,res) => {
  const auth = "Basic "+Buffer.from("opencode:"+process.env.OPENCODE_PASSWORD).toString("base64");
  assert.equal(req.headers.authorization,auth);
  const path=req.url.split("?")[0];
  if (path==="/api/event") {
    stream=res;
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    emit("server.connected",{});
    return;
  }
  const json = value => {res.setHeader("Content-Type","application/json");res.end(JSON.stringify(value));};
  if (path==="/api/session" && req.method==="GET") return json({data:[session],cursor:{next:null}});
  if (path==="/api/session/active") return json({data:{}});
  if (path==="/api/session" || path==="/api/session/fixture") return json({data:session});
  if (path==="/api/session/fixture/prompt") {
    let raw=""; for await(const chunk of req) raw+=chunk;
    assert.equal(JSON.parse(raw).delivery,"queue");
    assert.equal(JSON.parse(raw).text,"你好 😀");
    emit("session.inbox.delivered",{sessionID:"fixture",inboxID:"other"});
    emit("session.text.delta",{sessionID:"fixture",delta:"other turn"});
    emit("session.inbox.delivered",{sessionID:"fixture",inboxID:"inbox"});
    emit("session.reasoning.delta",{sessionID:"fixture",delta:"private"});
    emit("session.text.delta",{sessionID:"fixture",delta:"你好 😀"});
    json({data:{id:"inbox"}});
    emit("session.text.ended",{sessionID:"fixture",text:"你好 😀"});
    emit("session.execution.succeeded",{sessionID:"fixture"});
    return;
  }
  res.writeHead(404).end();
});
server.listen(0,"127.0.0.1",()=>console.log("server listening on http://127.0.0.1:"+server.address().port));
`);
  const adapter = new OpenCodeV2Adapter(harness("opencode-v2"), mock.file, mock.directory);
  try {
    expect(await adapter.list()).toHaveLength(1);
    const session = await adapter.create({ cwd: mock.directory, title: "Fixture" });
    const seen: AdapterEvent[] = [];
    await adapter.send(session, "你好 😀", value => seen.push(value));
    await expect.poll(() => seen.map(value => value.kind)).toEqual(["text", "text", "turn"]);
    expect(seen[0]).toEqual({ kind: "text", text: "你好 😀", mode: "delta" });
    expect(seen[2]).toMatchObject({ state: "completed" });
  } finally {
    await adapter.close();
    await mock.cleanup();
  }
});

it("negotiates and streams the explicitly registered external protocol", async () => {
  const mock = await fixture(`
const line=require("node:readline").createInterface({input:process.stdin});
line.on("line",raw=>{
  const {id,method,params}=JSON.parse(raw);
  const response=result=>console.log(JSON.stringify({id,result}));
  if (method==="initialize") return response({protocol:1,version:"1.0"});
  if (method==="session/list") return response([]);
  if (method==="session/create") return response({...params,nativeId:"fixture"});
  if (method==="turn/start") {
    response({});
    const emit=event=>console.log(JSON.stringify({method:"event",params:{streamId:params.streamId,event}}));
    emit({kind:"text",text:"external result",mode:"final"});
    emit({kind:"turn",state:"completed"});
  }
});
`);
  const adapter = new ExternalAdapter({ id: "external-fixture", name: "Fixture", command: mock.file, args: [], env: [] }, mock.directory);
  try {
    assert.equal(adapter.harness.status, "registered");
    expect(await adapter.list()).toEqual([]);
    assert.equal(adapter.harness.status, "available");
    const session = await adapter.create({ cwd: mock.directory, title: "External fixture" });
    const seen: AdapterEvent[] = [];
    await adapter.send(session, "query", value => seen.push(value));
    await expect.poll(() => seen.map(value => value.kind)).toEqual(["text", "turn"]);
    expect(seen[0]).toMatchObject({ text: "external result" });
  } finally {
    await adapter.close();
    await mock.cleanup();
  }
});

it("admits a Codex interface reporting an unlisted version", async () => {
  const fixtureCli = await fixture(`
if (process.argv.includes("--version")) { console.log("codex-cli 91.47.6-dev.9"); process.exit(0); }
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id,method} = JSON.parse(line);
  if (method === "initialize") console.log(JSON.stringify({id,result:{}}));
  if (method === "thread/list") console.log(JSON.stringify({id,result:{data:[]}}));
});
`);
  const { discoverHarnesses } = await import("../apps/server/src/native/discovery.ts");
  const original = process.env.WORKSHOP_CODEX;
  const openV1 = process.env.WORKSHOP_OPENCODE_V1;
  const openV2 = process.env.WORKSHOP_OPENCODE_V2;
  process.env.WORKSHOP_CODEX = fixtureCli.file;
  process.env.WORKSHOP_OPENCODE_V1 = join(fixtureCli.directory, "missing");
  process.env.WORKSHOP_OPENCODE_V2 = process.env.WORKSHOP_OPENCODE_V1;
  try {
    const result = (await discoverHarnesses(fixtureCli.directory)).find(probe => probe.harness.id === "codex");
    expect(result?.harness).toMatchObject({ version: "91.47.6-dev.9", status: "available" });
    expect(result?.adapter).toBeInstanceOf(CodexAdapter);
  } finally {
    if (original === undefined) delete process.env.WORKSHOP_CODEX;
    else process.env.WORKSHOP_CODEX = original;
    if (openV1 === undefined) delete process.env.WORKSHOP_OPENCODE_V1;
    else process.env.WORKSHOP_OPENCODE_V1 = openV1;
    if (openV2 === undefined) delete process.env.WORKSHOP_OPENCODE_V2;
    else process.env.WORKSHOP_OPENCODE_V2 = openV2;
    await fixtureCli.cleanup();
  }
});

it("uses the legacy OpenCode session API regardless of its configured binary version", async () => {
  const { OpenCodeV1Adapter } = await import("../apps/server/src/native/opencode-v1.ts");
  const mock = await fixture(`
const assert = require("node:assert/strict");
const http = require("node:http");
let stream;
function event(type, properties) { stream.write("data: "+JSON.stringify({type,properties})+"\\n\\n"); }
const session={id:"legacy", title:"旧版会话", directory:process.cwd()};
const server=http.createServer(async (req,res)=>{
 const route=req.url.split("?")[0];
 const json=data=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify(data));};
 if (route==="/event") {stream=res;res.writeHead(200,{"Content-Type":"text/event-stream"});event("server.connected",{});return;}
 if (route==="/session" && req.method==="GET") return json([session]);
 if (route==="/session" || route==="/session/legacy") return json(session);
 if (route==="/session/status") return json({});
 if (route==="/session/legacy/message") return json([{info:{role:"assistant"},parts:[{type:"text",text:"你好 😀"},{type:"reasoning",text:"private"}]}]);
 if (route==="/session/legacy/prompt_async") {
   let raw=""; for await(const data of req) raw+=data;
   assert.equal(JSON.parse(raw).parts[0].text,"中文测试");
   res.writeHead(204).end();
   const part={sessionID:"legacy", id:"pt",type:"text",text:"你好 😀"};
   event("message.part.updated",{part});
   event("message.part.delta",{sessionID:"legacy",partID:"pt",field:"text",delta:"你好 😀"});
   event("message.part.updated",{part:{...part,time:{end:1}}});
   event("session.idle",{sessionID:"legacy"});
   return;
 }
 res.writeHead(404).end();
});
const port=Number(process.argv[process.argv.indexOf("--port")+1]);
server.listen(port,"127.0.0.1",()=>console.log("opencode server listening on http://127.0.0.1:"+server.address().port));
`);
  const adapter = new OpenCodeV1Adapter(harness("opencode-v1"), mock.file, mock.directory);
  try {
    await adapter.probe();
    const session = await adapter.create({ cwd: mock.directory, title: "Fixture" });
    const seen: AdapterEvent[] = [];
    await adapter.send(session, "中文测试", value => seen.push(value));
    await expect.poll(() => seen.map(value => value.kind)).toEqual(["text", "text", "turn"]);
    expect(seen[0]).toEqual({ kind: "text", text: "你好 😀", mode: "delta" });
    expect(await adapter.history(session)).toEqual([{ role: "assistant", text: "你好 😀" }]);
  } finally {
    await adapter.close();
    await mock.cleanup();
  }
});

it("recovers only the visible final associated with the OpenCode prompt after a textless SSE completion", async () => {
  const mock = await fixture(`
const http = require("node:http");
let stream, selected;
const stamp = Date.now();
const emit = (type,data) => stream.write("data: "+JSON.stringify({type,data})+"\\n\\n");
const session = {id:"fixture",title:"Fixture",location:{directory:process.cwd()}};
const server=http.createServer(async (req,res)=>{
  const path=req.url.split("?")[0];
  const json = value => {res.setHeader("Content-Type","application/json");res.end(JSON.stringify(value));};
  if(path==="/api/event"){stream=res;res.writeHead(200,{"Content-Type":"text/event-stream"});emit("server.connected",{});return;}
  if(path==="/api/session/active")return json({data:{}});
  if(path==="/api/session"||path==="/api/session/fixture")return json({data:session});
  if(path==="/api/session/fixture/prompt"){
    let raw="";for await(const block of req)raw+=block;
    selected=JSON.parse(raw).text;
    const id=selected==="可见"?"recent":"reasoning";
    json({data:{id}});
    emit("session.inbox.delivered",{sessionID:"fixture",inboxID:id});
    emit("session.execution.succeeded",{sessionID:"fixture"});
    return;
  }
  if(path==="/api/session/fixture/message"){
    const history=selected==="可见"?[
      {type:"assistant",finish:"stop",time:{completed:stamp},content:[{type:"reasoning",text:"private"},{type:"text",text:"正确的公开回复"}]},
      {type:"user",id:"recent",time:{created:stamp},text:"可见"}
    ]:[
      {type:"assistant",finish:"stop",time:{completed:stamp},content:[{type:"reasoning",text:"private"}]},
      {type:"user",id:"reasoning",time:{created:stamp},text:"仅推理"},
      {type:"assistant",finish:"stop",time:{completed:stamp-1000},content:[{type:"text",text:"前一轮答案"}]},
      {type:"user",id:"earlier",time:{created:stamp-1000},text:"可见"}
    ];
    return json({data:history,cursor:{}});
  }
  res.writeHead(404).end();
});
server.listen(0,"127.0.0.1",()=>console.log("server listening on http://127.0.0.1:"+server.address().port));
`);
  const adapter = new OpenCodeV2Adapter(harness("opencode-v2"), mock.file, mock.directory);
  try {
    const session = await adapter.create({ cwd: mock.directory, title: "Fixture" });
    const events: AdapterEvent[] = [];
    await adapter.send(session, "可见", event => events.push(event));
    await expect.poll(() => events.map(event => event.kind)).toEqual(["text", "turn"]);
    expect(events[0]).toEqual({ kind: "text", mode: "final", text: "正确的公开回复" });
    events.length = 0;
    await adapter.send(session, "仅推理", event => events.push(event));
    await expect.poll(() => events.map(event => event.kind)).toEqual(["turn"]);
    expect(events[0]).toMatchObject({ state: "completed", text: expect.stringContaining("没有可见") });
  } finally {
    await adapter.close();
    await mock.cleanup();
  }
});
