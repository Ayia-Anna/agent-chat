"""Check pending questions against an isolated room and a simulated Codex turn."""
import json
import subprocess
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)

SERVER = """
import {createInterface} from 'node:readline';
import {openDatabase, RoomStore, AdapterRegistry, RoomScheduler, AgentChatMcpHandler,
        createHttpServer} from './packages/server/src/index.ts';
import {requestInteraction} from './packages/server/src/interactions.ts';
globalThis.fetch = async () => Response.json({tag_name:'v0.0.0',draft:false,prerelease:false});
const store = new RoomStore(openDatabase(':memory:'));
const adapters = new AdapterRegistry();
adapters.probeAll = async () => [];
adapters.codex.discover = async () => [];
adapters.codex.submit = async ({deliveryId})=>({
  state:'running',nativeRequestId:'agent-chat-'+deliveryId,nativeTurnId:'original-turn'
});
adapters.codex.reconcile = async ()=>({state:'running',nativeTurnId:'original-turn'});
const scheduler = new RoomScheduler(store, adapters);
const roomId=store.createRoom({name:'测试群',mode:'live',projectName:'',budgetTotal:5}).id;
const binding=store.upsertBinding({
  product:'codex',surface:'test',nativeSessionId:'fixture',projectPath:process.cwd(),
  nativeTitle:'测试',displayName:'测试成员',origin:'original',onlineState:'auto_reply',isDemo:false,
  capabilities:{discover:'pair',deliver:'sidecar',wake:'unverified',reply:'explicit_mcp',
    stream:false,cancel:'manual',idempotentSend:false,toolIsolation:'host_policy'}
});
store.addMembersBatch(roomId,[{bindingId:binding.id}]);
const seat=store.listMembers(roomId,false).find(m=>m.bindingId);
const message=scheduler.sendMessage({roomId,mode:'mention',text:'请设计数据存储方案。',
  responderMemberIds:[seat.memberId]});
await scheduler.drain();
const id=message.deliveries[0].id;
store.db.prepare('INSERT INTO codex_branches(delivery_id,source_binding_id) VALUES (?,?)')
  .run(id,binding.id);
const app=createHttpServer(store,scheduler,adapters,new AgentChatMcpHandler(store,scheduler),
  {port:0,staticDir:process.argv[1]});
console.log(JSON.stringify({url:(await app.listen()).url,roomId,messageId:message.message.id}));
for await (const line of createInterface({input:process.stdin})){
  const item=JSON.parse(line);
  if(item.queueFixture){
    for(const name of ['A','B']){
      store.createProject('live',name,[process.cwd()]);
      store.createRoom({id:'room_queue_'+name, name, mode:'live', projectName:name});
    }
    store.addMembersBatch('room_queue_A',['阿甲','阿乙'].map(name=>({
      bindingId:store.upsertBinding({...binding,id:undefined,nativeSessionId:name,displayName:name}).id
    })));
    console.log('ready');
  } else if(item.queueReply){
    const current=store.listMessages('room_queue_A')[0].deliveries.filter(d=>d.state==='running');
    if(current.length!==1) throw Error('Expected one active speaker');
    const result=store.publishDeliveryReply(current[0].id,item.queueReply);
    if(!result.ok) throw Error(result.error);
    await scheduler.drain();
  } else if(item.history){
    for(let n=0;n<60;n++)scheduler.sendMessage({roomId,mode:'post_only',text:'后续讨论 '+n});
  } else {
    for(const body of item.parallel ?? [item]) requestInteraction(store,id,body)
      .then(answer=>console.log(JSON.stringify(answer)));
  }
}
"""

def exercise_ui(browser, fixture):
    target = json.loads(fixture.stdout.readline())
    page = browser.new_page(viewport={"width": 1440, "height": 950})
    page.add_init_script("window.chrome.webview = Object.assign(new EventTarget(),{postMessage(){}})")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(6000)
    url = target.pop("url")
    page.goto(url)
    card = page.locator(".interaction-card")
    chip = page.locator(".del-chip")
    expect(chip).to_contain_text("可写分支 · 执行中")
    expect(chip).to_have_attribute("title","已在原项目的可写对话分支继续，原会话保留。")
    expect(page.locator(".interaction-links")).to_have_count(0)

    def prompt(body):
        fixture.stdin.write(json.dumps(body)+"\n")
        fixture.stdin.flush()

    def answer(button, body):
        with page.expect_response(lambda response: response.url.endswith("/answer")) as res:
            card.get_by_role("button", name=button).click()
        assert res.value.ok and res.value.request.post_data_json == body
        assert json.loads(fixture.stdout.readline()) == body
        expect(card).to_have_count(0)

    prompt(dict(kind="question", canSkip=True, questions=[
        dict(id="db", question="使用哪种数据库？", allowText=True, options=[
            dict(label="SQLite", description="适合单机使用"), dict(label="PostgreSQL")]),
        dict(id="formats", question="导出格式", multiple=True, allowText=True,
             options=[dict(label="JSON"), dict(label="CSV")]),
        dict(id="token", question="测试口令", secret=True),
    ]))
    expect(chip).to_contain_text("等待你回答")
    badge = page.locator(".room-item .pending-count")
    expect(badge).to_have_text("待回答 1")
    card.get_by_role("radio", name="SQLite").check()
    card.get_by_role("checkbox", name="JSON").check()
    card.get_by_role("checkbox", name="CSV").check()
    card.get_by_label("其他回答").last.fill("TSV")
    expect(card.get_by_role("button", name="提交回答")).to_be_disabled()
    card.locator('input[type="password"]').fill("sample")
    expect(card.get_by_role("button", name="提交回答")).to_be_enabled()
    chip.click()
    page.get_by_role("button",name="重新检查回复").click()
    expect(page.locator(".delivery-panel [role=status]")).to_contain_text("未重发")
    page.keyboard.press("Escape")
    expect(card.get_by_role("radio", name="SQLite")).to_be_checked()
    answer("提交回答", {"answers":{"db":["SQLite"],"formats":["JSON","CSV","TSV"],"token":["sample"]}})
    expect(chip).to_contain_text("执行中")
    expect(badge).to_have_count(0)
    prompt(dict(kind="question", canSkip=True, description="导出选项", questions=[
        dict(id="mode",question="选择模式",options=[dict(label="手动"),dict(label="自动")]),
        dict(id="n",question="份数",inputType="integer",min=1,max=5,
             when=[dict(key="mode", op="eq", value="手动")]),
        dict(id="note",question="备注",optional=True),
    ]))
    expect(card.get_by_text("导出选项")).to_be_visible()
    expect(card.get_by_label("份数")).to_have_count(0)
    card.get_by_role("radio",name="手动").check()
    card.get_by_label("份数").fill("6")
    expect(card.get_by_role("alert")).to_contain_text("不能大于 5")
    expect(card.get_by_role("button",name="提交回答")).to_be_disabled()
    card.get_by_role("radio",name="自动").check()
    expect(card.get_by_label("份数")).to_have_count(0)
    answer("提交回答", {"answers":{"mode":["自动"],"n":[],"note":[]}})
    prompt(dict(kind="approval", canSkip=False, questions=[
        dict(id="decision", question="允许执行当前命令？", options=[dict(label="仅本次允许"),dict(label="拒绝")])
    ]))
    expect(card).to_be_visible()
    page.reload()
    expect(chip).to_contain_text("等待你授权")
    # A room paused in another window hides questions. Resume must restore
    # them by SSE, even without a new prompt or page reload.
    token = page.request.get(url + "/v1/bootstrap").json()["token"]
    for action, count in (("pause", 0), ("resume", 1)):
        result = page.request.post(f"{url}/v1/rooms/{target['roomId']}/{action}",
                                   headers={"Authorization": f"Bearer {token}"})
        assert result.ok, result.text()
        expect(card).to_have_count(count)
    expect(card.get_by_role("button", name="跳过")).to_have_count(0)
    expect(card.get_by_role("button", name="提交选择")).to_be_disabled()
    card.get_by_role("radio", name="拒绝").check()
    answer("提交选择", {"answers":{"decision":["拒绝"]}})
    prompt(dict(kind="question", canSkip=True, questions=[dict(id="more", question="还有哪些补充？")]))
    answer("跳过", {"skip":True})
    prompt(dict(parallel=[
        dict(kind="question",canSkip=True,questions=[dict(id="value",question=label)])
        for label in ("第一个问题", "第二个问题")
    ]))
    expect(card).to_have_count(2)
    expect(badge).to_have_text("待回答 2")
    card.get_by_label("第一个问题").fill("A")
    card.get_by_label("第二个问题").fill("B")
    card.filter(has_text="第二个问题").get_by_role("button",name="提交回答").click()
    expect(card).to_have_count(1)
    expect(badge).to_have_text("待回答 1")
    assert json.loads(fixture.stdout.readline()) == {"answers":{"value":["B"]}}
    expect(card.get_by_label("第一个问题")).to_have_value("A")
    answer("提交回答",{"answers":{"value":["A"]}})
    prompt(dict(history=True))
    expect(page.get_by_text("后续讨论 49",exact=True)).to_be_attached()
    page.reload()
    expect(page.get_by_text("后续讨论 59",exact=True)).to_be_attached()
    expect(chip).to_have_count(0)
    prompt(dict(kind="external", canSkip=False, questions=[dict(id="q",question="桌面会话正在等待确认。")]))
    expect(page.locator(".interaction-links")).to_be_visible()
    page.evaluate("data=>chrome.webview.dispatchEvent(new MessageEvent('message',{data}))",
                  dict(type="chat:mention",**target))
    expect(card).to_be_in_viewport()
    expect(card.get_by_role("button",name="前往原会话")).to_be_visible()
    expect(card.get_by_role("button",name="提交回答")).to_have_count(0)
    expect(page.locator(".interaction-links")).to_have_count(0)
    page.locator(".msg-list").evaluate("list => list.scrollTop = list.scrollHeight")
    page.locator(".interaction-links button").click()
    expect(card).to_be_in_viewport()
    page.route("**/v1/interactions/*/open", lambda route:route.fulfill(json={"ok":True}))
    with page.expect_request(lambda r:r.url.endswith("/open") and r.method=="POST"):
        card.get_by_role("button",name="前往原会话").click()
    prompt(dict(queueFixture=True))
    assert fixture.stdout.readline().strip() == "ready"
    exercise_queues(page, url, prompt)
    assert not errors, errors
    page.close()

def exercise_queues(page, url, prompt):
    def settings():
        page.locator(".desk .rail-head", has_text="群聊设置").click()
        expect(page.locator(".dispatch-limits")).to_be_visible()
        return page.get_by_role("switch", name="同项目跨群排队")

    expect(settings()).to_have_count(0)
    for name, checked in [("A",False), ("B",True), ("A",False)]:
        page.goto(url + "/#room/live/room_queue_" + name)
        expect(page.locator(".room-context h1")).to_have_text(name)
        switch = settings()
        if checked:
            expect(switch).to_be_checked()
            switch.press("Space")
            expect(switch).not_to_be_checked()
        else:
            expect(switch).not_to_be_checked()
            switch.click()
            expect(switch).to_be_checked()

    # Mention in reverse seat order. Let the real HTTP/SSE paths replace
    # the waiting seat with a delivery before the second member passes.
    editor = page.locator(".mention-editor")
    for name in ("阿乙", "阿甲"):
        editor.press("End")
        editor.press_sequentially("@")
        page.get_by_role("option").filter(has_text=name).click()
    with page.expect_response(lambda r:r.url.endswith("/messages") and r.request.method=="POST") as sent:
        editor.press("Control+Enter")
    assert len(sent.value.json()["deliveries"]) == 1
    chips = page.locator(".delivery-bar .del-chip")
    expect(chips).to_have_text(["@阿乙 · 执行中", "@阿甲 · 等待发言"])
    prompt(dict(queueReply="已完成"))
    expect(chips).to_have_text(["@阿乙 · 已回答", "@阿甲 · 执行中"])
    prompt(dict(queueReply="<ac-pass/>"))
    expect(chips).to_have_text(["@阿乙 · 已回答", "@阿甲 · 已跳过"])
    page.reload()
    expect(chips).to_have_text(["@阿乙 · 已回答", "@阿甲 · 已跳过"])

def verify_interactions(out):
    with subprocess.Popen(["node","--input-type=module","-e",SERVER,out],
                          cwd=ROOT,stdout=subprocess.PIPE,stdin=subprocess.PIPE,
                          text=True,creationflags=HIDDEN) as fixture:
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome", headless=True)
                exercise_ui(browser, fixture)
                browser.close()
        finally:
            fixture.terminate()
            fixture.wait(timeout=8)

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as out:
        subprocess.run(["node", ROOT/"node_modules/vite/bin/vite.js","build","--outDir",out],
                       cwd=ROOT/"apps/web",check=True,creationflags=HIDDEN)
        verify_interactions(out)
        print("Interaction UI passed")
