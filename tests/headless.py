"""Headless smoke test. Requires Python Playwright and Chrome, never uses the live service."""
from pathlib import Path
import subprocess
import json
import tempfile
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
SERVER = """
import {openDatabase, RoomStore, AdapterRegistry, RoomScheduler, AgentChatMcpHandler,
        createHttpServer, seedDemoWorkspace} from './packages/server/src/index.ts';
const fetchLocal = globalThis.fetch;
globalThis.fetch = (url,...args) => String(url).startsWith('https://api.github.com/')
  ? Promise.resolve(Response.json({tag_name:'v0.0.0',draft:false,prerelease:false}))
  : fetchLocal(url,...args);
const store = new RoomStore(openDatabase(':memory:'));
seedDemoWorkspace(store);
store.db.prepare(`INSERT INTO session_invites(request_id,room_id,fingerprint,state,created_at,product,revision)
  VALUES ('ui-recovery','room_demo_render','fixture','creating',?,'codex','1')`).run(new Date().toISOString());
const adapters = new AdapterRegistry();
adapters.codex.discover=async()=>[];
const probe=adapters.probeAll.bind(adapters);
adapters.probeAll=async (db,demo)=>demo?probe(db,true):[];
const scheduler = new RoomScheduler(store, adapters);
for(let i=1;i<=115;i++) scheduler.sendMessage({roomId:'room_demo_mat',mode:'post_only',text:'page-test-'+i});
const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler),
  {port: 0, staticDir: process.argv[1]});
process.stdin.once('data', () => {
  store.transaction(() => {
    for (let i = 0; i < 600; i++) store.emitEvent('room_demo_render', 'delivery.updated', {});
    store.emitEvent('room_demo_mat', 'delivery.updated', {});
  });
});
console.log((await app.listen()).url);
"""

def verify(url, fixture):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 950})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("response", lambda r: errors.append((r.status, r.url)) if r.status >= 400 else None)
        page.set_default_timeout(5000)
        page.goto(url)
        def click(text):
            page.get_by_text(text, exact=True).filter(visible=True).first.click()
        def tab(text):
            if text=="群聊":
                if not page.locator('.chat-workspace').is_visible():
                    page.locator('.rail-return:visible').click()
                expect(page.locator('.chat-workspace')).to_be_visible()
            else:
                page.locator(".rail-links button").filter(has_text=text).first.click()
        mode = page.locator(".title-status")
        def switch_workspace(button, expected):
            tab("设置")
            page.locator(".room-item:visible").filter(has_text="工作区模式").click()
            page.get_by_role("button", name=button, exact=True).click()
            expect(mode).to_contain_text(expected)
            expect(page.locator(".title-section")).to_have_text("REVIEW LOG")
        def enter_demo():
            expect(mode).to_contain_text("真实工作区")
            expect(page.locator(".empty-chat")).to_be_visible()
            expect(page.locator(".rail-links button")).to_have_count(3)
            expect(page.locator(".rail-links")).not_to_contain_text("演示区")
            switch_workspace("进入演示区", "演示区 · 模拟回复")
        enter_demo()
        chat = page.locator(".composer .mention-editor")
        page.locator(".room-item").filter(has_text="渲染管线优化").click()
        expect(page.locator(".seat-name").first).to_be_visible()
        expect(page.locator(".topbar")).to_have_count(0)
        assert page.locator(".brand svg").bounding_box()["width"]>=22
        expect(page.locator(".bottombar")).to_have_count(0)
        bar=page.locator(".titlebar").bounding_box()
        assert bar["y"]==0 and bar["height"]==34
        assert page.locator(".projects").bounding_box()["y"]==bar["height"]
        assert page.locator(".projects").evaluate("el=>getComputedStyle(el).backgroundColor===getComputedStyle(document.querySelector('.titlebar')).backgroundColor")
        assert page.locator('.signal-strip rect[fill="#ed7546"]').first.bounding_box()["y"]==0
        stripes=page.locator(".signal-strip path")
        expect(stripes).to_have_count(13)
        bars=[s.bounding_box() for s in stripes.all()[1:]]
        for i,b in enumerate(bars):
            assert b["height"]==10 and b["width"]==6 and abs(b["y"]-bars[0]["y"]-8*i)<0.01
        marks=page.locator(".title-section rect")
        expect(marks).to_have_count(4)
        assert {(r.bounding_box()["y"],r.bounding_box()["height"]) for r in marks.all()}=={(13,8)}
        assert page.locator(".projects .rail-head").first.bounding_box()["y"]==55
        assert abs(page.locator(".brand path").first.bounding_box()["y"]-page.locator(".title-section svg").bounding_box()["y"])<0.5
        tools=page.locator(".title-tools")
        back=tools.get_by_title("后退")
        forward=tools.get_by_title("前进")
        page.wait_for_timeout(250)
        snapshots=[]
        def track_snapshot(req):
            if "/v1/rooms?mode=" in req.url or "/v1/approvals?mode=" in req.url:
                snapshots.append(req.url)
        page.on("request",track_snapshot)
        page.locator(".room-item").filter(has_text="材质工具开发").click()
        expect(page.locator(".room-overview h1")).to_have_text("材质工具开发")
        expect(page.locator(".title-status")).to_have_attribute("data-connection","online")
        page.wait_for_timeout(150)
        # Delivery bursts from a different group must not reload global snapshots.
        calls=[]
        def track_delta(req):
            if "/v1/rooms/room_demo_mat/messages?" in req.url:
                calls.append(req.url)
        page.on("request",track_delta)
        with page.expect_response(lambda res: "/v1/rooms/room_demo_mat/messages?" in res.url):
            fixture.write("emit\n")
            fixture.flush()
        page.wait_for_timeout(150)
        page.remove_listener("request",track_delta)
        assert len(calls)==1 and "afterSeq=" in calls[0],calls
        page.remove_listener("request",track_snapshot)
        assert not snapshots,snapshots
        tab("设置")
        expect(page.locator(".title-section")).to_have_text("PREFERENCES")
        expect(page.locator(".page-header h1:visible")).to_be_visible()
        back.click()
        expect(page.locator(".room-overview h1")).to_have_text("材质工具开发")
        back.click()
        expect(page.locator(".room-overview h1")).to_have_text("渲染管线优化")
        forward.click()
        expect(page.locator(".room-overview h1")).to_have_text("材质工具开发")
        back.click()
        expect(page.locator(".title-section")).to_have_text("REVIEW LOG")
        desk=page.locator(".desk")
        expect(desk.locator(".room-requests details")).to_have_count(2)
        expect(desk).not_to_contain_text("本群任务")
        expect(desk).not_to_contain_text("讨论结论")
        expect(page.locator(".rail-links")).not_to_contain_text("任务与结论")
        title=page.locator(".room-overview").bounding_box()
        right=page.locator('.people').bounding_box()
        assert abs(title["x"]+title["width"]-right["x"]-right["width"]) < 1
        assert abs(title["x"]-page.locator(".content-pane").bounding_box()["x"])<1
        divider=page.get_by_role("separator",name="调整成员栏宽度")
        def rail_width():
            return page.locator(".people").bounding_box()["width"]
        assert page.locator(".projects").bounding_box()["width"] >= 222
        assert right["width"] == round(title["width"]*.315)
        pos=divider.bounding_box()
        x,y=pos["x"]+pos["width"]/2,pos["y"]+pos["height"]/2
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x-90,y+60,steps=5)
        page.mouse.up()
        assert rail_width()==right["width"]+90
        page.reload()
        enter_demo()
        expect(page.locator(".room-item.active:visible")).to_contain_text("材质工具开发")
        page.locator(".room-item").filter(has_text="渲染管线优化").click()
        expect(divider).to_have_attribute("aria-valuenow",str(int(right["width"]+90)))
        page.set_viewport_size({"width":2560,"height":1290})
        logo=page.locator(".brand svg").bounding_box()
        assert logo==dict(x=24,y=10.5,width=24,height=22),logo
        assert page.locator(".brand span").evaluate("el=>getComputedStyle(el).fontSize")=="20px"
        wide=page.locator(".room-surface").bounding_box()["width"]
        expect(divider).to_have_attribute("aria-valuenow",str(round((right["width"]+90)/title["width"]*wide)))
        divider.press("ArrowRight")
        assert rail_width()==round((right["width"]+90)/title["width"]*wide)-16
        divider.press("End")
        assert rail_width()==280
        divider.dblclick()
        assert rail_width()==550
        page.set_viewport_size({"width":991,"height":720})
        expect(divider).to_have_attribute("aria-valuenow","293")
        divider.press("Home")
        assert page.locator(".content-pane").bounding_box()["width"]>=469
        divider.press("Enter")
        page.set_viewport_size({"width":1440,"height":950})
        expect(divider).to_have_attribute("aria-valuenow",str(int(right["width"])))
        desk.locator(".room-requests summary").first.click()
        expect(desk.locator(".desk-choice").first).to_be_visible()
        desk.locator(".room-requests summary").first.click()
        page.locator(".person").filter(has_text="审查").locator("button").first.click()
        click("权限")
        panel=page.locator(".member-panel")
        native=panel.get_by_role("switch",name="允许原生生成文件和图片")
        exports=panel.get_by_role("switch",name="允许回传附件")
        expect(native).to_be_checked()
        exports.uncheck()
        expect(native).to_be_enabled()
        expect(native).to_be_checked()
        exports.check()
        expect(native).to_be_checked()
        native.uncheck()
        click("保存")
        expect(panel).to_have_count(0)
        page.locator(".person").filter(has_text="审查").locator("button").first.click()
        click("权限")
        expect(native).not_to_be_checked()
        native.check()
        panel.get_by_role("switch",name="自动允许写入隔离工作树").check()
        switches=panel.get_by_role("switch")
        expect(switches).to_have_count(3)
        def check_switches():
            # The panel repositions on resize. Sample all controls in a single layout frame.
            boxes=switches.evaluate_all("items=>items.map(item=>item.getBoundingClientRect().toJSON())")
            assert len({(b["x"],b["width"],b["height"]) for b in boxes})==1, boxes
            assert all(item.evaluate("e=>e.parentElement.scrollWidth<=e.parentElement.clientWidth") for item in switches.all())
        check_switches()
        panel.evaluate("e=>e.style.width='285px'")
        check_switches()
        panel.evaluate("e=>e.style.removeProperty('width')")
        panel.get_by_role("switch",name="自动允许写入隔离工作树").uncheck()
        expect(native).to_be_checked()
        click("保存")
        expect(desk.locator(".room-requests details")).to_have_count(2)
        desk.locator(".room-requests summary").first.click()
        page.once("dialog",lambda d:d.accept())
        with page.expect_response(lambda r:r.url.endswith("/resolve")) as accepted:
            desk.get_by_text("允许一次",exact=True).first.click()
        assert accepted.value.ok
        expect(desk.locator(".room-requests details")).to_have_count(1)
        expect(panel).to_have_count(0)
        balance=page.locator(".room-budget span")
        refill=page.get_by_role("button",name="补充额度",exact=True)
        expect(balance).to_have_text("20 / 20 次")
        expect(refill).to_be_disabled()
        settings=desk.locator(".rail-head",has_text="群聊设置")
        settings.click()
        group_cap=desk.get_by_label("本群发言上限",exact=True)
        expect(group_cap).to_have_value("20")
        group_cap.fill("0")
        save_cap=desk.get_by_role("button",name="保存本群发言上限")
        expect(save_cap).to_be_disabled()
        group_cap.fill("32")
        save_cap.click()
        expect(balance).to_have_text("20 / 32 次")
        page.get_by_role("button",name="按次数补充").click()
        click("+6")
        qty=page.get_by_label("自定义次数")
        expect(qty).to_have_value("6")
        qty.fill("13")
        expect(page.get_by_text("确认补充",exact=True)).to_be_disabled()
        qty.fill("8")
        click("确认补充")
        expect(balance).to_have_text("28 / 32 次")
        refill.click()
        expect(balance).to_have_text("32 / 32 次")
        expect(refill).to_be_disabled()
        desk.get_by_role("button",name="恢复默认",exact=False).click()
        expect(balance).to_have_text("20 / 20 次")
        expect(desk.get_by_text("跟随默认上限")).to_be_visible()
        group_cap.fill("1")
        save_cap.click()
        expect(balance).to_have_text("1 / 1 次")
        chat.fill("一起看一下 ")
        chat.press("End")
        chat.press_sequentially("@")
        click("@所有成员")
        gap=page.locator(".quota-gap")
        expect(gap).to_contain_text("调高上限")
        expect(gap.locator("button")).to_have_count(0)
        desk.get_by_role("button",name="恢复默认",exact=False).click()
        expect(balance).to_have_text("1 / 20 次")
        gap.get_by_role("button",name="补足额度").click()
        expect(gap).to_have_count(0)
        expect(chat).to_contain_text("@所有成员")
        expect(balance).to_have_text("5 / 20 次")
        chat.fill("")
        refill.click()
        expect(balance).to_have_text("20 / 20 次")
        settings.click()
        quotes=page.locator(".quote-box")
        expect(quotes.first).to_be_visible()
        expect(quotes.first.locator(".quote-source")).to_have_text("#02 架构")
        expect(quotes.nth(1).locator(".quote-source")).to_have_text("#03 排障")
        assert quotes.evaluate_all("""items => items.every(item =>
            getComputedStyle(item).borderLeftColor === 'rgb(255, 121, 70)')""")
        expect(page.get_by_label("消息可见范围")).to_have_count(0)
        expect(page.get_by_text("讨论与恢复",exact=True)).to_have_count(0)
        expect(desk.locator(".rail-head").last).to_have_text("群聊设置")
        expect(desk.locator(".rail-head",has_text="消息回执")).to_have_count(0)
        desk.locator(".rail-head",has_text="未完成邀请").click()
        pending=page.locator(".pending-invites")
        expect(pending).to_contain_text("结果未知")
        expect(pending.get_by_role("button",name="核对并入群")).to_be_disabled()
        page.once("dialog",lambda box:box.accept())
        pending.get_by_role("button",name="放弃邀请").click()
        expect(pending).to_have_count(0)
        expect(desk.locator(".rail-head",has_text="未完成邀请")).to_have_count(0)
        caps=page.locator(".dispatch-limits")
        desk.locator(".rail-head",has_text="群聊设置").click()
        caps.locator("input").first.fill("5")
        with page.expect_response(lambda r:r.url.endswith("/dispatch") and r.request.method=="PATCH") as updated:
            caps.locator("button").first.click()
        assert updated.value.ok and updated.value.json()["limits"][0]["ceiling"]==5
        expect(caps.locator("button").first).to_have_text("已保存")
        desk.locator(".rail-head",has_text="群聊设置").click()
        expect(caps).to_have_count(0)
        desk.locator(".rail-head",has_text="群聊设置").click()
        expect(caps.locator("input").first).to_have_value("5")
        desk.locator(".rail-head",has_text="群聊设置").click()
        header=page.locator(".projects .rail-head")
        def center(item,axis):
            b=item.bounding_box()
            return b[axis]+b["width" if axis=="x" else "height"]/2
        assert abs(center(header.locator("span"),"y")-center(header.locator("button"),"y"))<=1
        assert abs(center(header.locator("button"),"x")-center(page.locator(".folder>div button:last-child").first,"x"))<=1
        for icon in page.locator(".projects .rail-head button svg, .folder>div button:last-child svg").all():
            for axis in ["x","y"]:
                assert abs(center(icon,axis)-center(icon.locator("xpath=.."),axis))<=1
        tools=page.locator(".composer-tools svg")
        expect(tools).to_have_count(2)
        expect(page.locator(".composer-targets .pick svg")).to_have_count(1)
        for icon in tools.all():
            assert abs(center(icon,"y")-center(tools.first,"y"))<=1
        page.set_viewport_size({"width":1024,"height":720})
        expect(desk).to_be_visible()
        expect(page.locator(".desk-open")).to_have_count(0)
        for source in page.locator(".seat-name small").all():
            assert source.evaluate("el=>el.scrollWidth<=el.clientWidth")
        page.set_viewport_size({"width":1440,"height":950})
        click("暂停")
        expect(page.locator(".room-context small")).to_have_text("已暂停")
        click("恢复")
        expect(page.locator(".room-context small")).to_have_text("进行中")
        crowns=page.locator(".manager-action")
        active=page.locator('.manager-action[data-active="true"]')
        for index in (0,1):
            crowns.nth(index).click()
            click("确认指派")
            expect(crowns.nth(index)).to_have_attribute("data-active","true")
            expect(active).to_have_count(1)
        active.click()
        click("确认撤销")
        expect(active).to_have_count(0)
        chat.focus()
        def placeholder():
            return chat.evaluate("el=>getComputedStyle(el,'::before').content")
        assert "输入消息" in placeholder()
        ime=page.context.new_cdp_session(page)
        def compose(text):
            ime.send("Input.imeSetComposition",dict(text=text,selectionStart=len(text),selectionEnd=len(text)))
        compose("a")
        assert placeholder() == "none"
        compose("")
        assert "输入消息" in placeholder()
        compose("ni")
        ime.send("Input.insertText",dict(text="你"))
        ime.detach()
        expect(chat).to_have_text("你")
        assert placeholder() == "none"
        chat.press("Backspace")
        assert chat.text_content() == ""
        assert "输入消息" in placeholder()
        chat.evaluate("""el=>{
          el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
          el.innerHTML='<div>组词</div>';
          el.dispatchEvent(new InputEvent('input',{isComposing:true,data:'组词',bubbles:true}));
        }""")
        expect(chat.locator("div")).to_have_text("组词")
        assert placeholder() == "none"
        chat.evaluate("""el=>el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'组词'}))""")
        expect(chat.locator("div")).to_have_count(0)
        expect(chat).to_have_text("组词")
        assert placeholder() == "none"
        chat.fill("")
        assert "输入消息" in placeholder()
        chat.press_sequentially("a@")
        pop=page.locator(".mention-pop")
        expect(pop).to_be_visible()
        chat.press_sequentially("b")
        expect(pop).not_to_be_visible()
        expect(chat).to_have_text("a@b")
        chat.press("ArrowLeft")
        chat.press_sequentially("@")
        chat.press("ArrowUp")
        expect(pop.locator("button").last).to_have_attribute("aria-selected","true")
        chat.press("ArrowDown")
        chat.press("ArrowDown")
        chat.press("Enter")
        assert chat.text_content().count("@")==2
        expect(page.locator(".target-chip")).to_have_count(0)
        chat.press_sequentially("@")
        chat.press("Escape")
        expect(pop).not_to_be_visible()
        chat.fill("")
        page.locator('[title="引用此消息"]').first.click()
        assert chat.text_content().startswith("@")
        # Quote schedules caret placement on the next frame. Let it finish before replacing the selection.
        expect(chat).to_be_focused()
        chat.fill("隔离草稿")
        expect(chat).to_have_text("隔离草稿")
        page.locator(".room-item").filter(has_text="材质工具开发").click()
        expect(desk.locator(".room-requests details")).to_have_count(0)
        expect(page.locator('.msg-row')).to_have_count(50)
        click('查看更早消息')
        expect(page.get_by_text('page-test-16', exact=True)).to_be_visible()
        click('下一页')
        expect(page.get_by_text('page-test-115', exact=True)).to_be_visible()
        expect(chat).to_have_text("")
        expect(page.locator(".composer")).not_to_contain_text("引用 #")
        tab("成员库")
        expect(page.locator(".row-item")).to_have_count(7)
        tab("群聊")
        page.locator(".room-item").filter(has_text="渲染管线优化").click()
        expect(chat).to_have_text("隔离草稿")
        expect(page.locator(".composer")).to_contain_text("引用 #")
        expect(page.get_by_label("讨论模式")).to_have_count(0)
        chat.press("End")
        chat.press_sequentially("@")
        expect(pop.get_by_text("@全部 Codex")).to_have_count(0)
        click("@所有成员")
        expect(chat.locator(".inline-mention")).to_have_text("@所有成员")
        assert chat.text_content().count("@")==1
        expect(page.get_by_text("自动主持 · 两轮")).to_have_count(0)
        chat.fill("正文暂不点名")
        expect(page.get_by_text("自动主持 · 两轮")).to_have_count(0)
        chat.press("End")
        chat.press_sequentially("@")
        pop.locator("button").nth(1).click()
        chip=chat.locator(".inline-mention")
        expect(chip).to_have_count(1)
        expect(chip).to_have_css("color","rgb(255, 121, 70)")
        chip.click()
        expect(page.locator(".member-panel")).to_be_visible()
        page.locator(".member-panel").get_by_text("取消",exact=True).click()
        chat.press("End")
        chat.press("Backspace")
        expect(chip).to_have_count(0)
        repo_url="https://github.com/hi-godot/godot-ai"
        chat.fill("最新版："+repo_url)
        for i in [1,2]:
            chat.press("End")
            chat.press_sequentially("@")
            pop.locator("button").nth(i).click()
        def verify_url_mentions(block):
            expect(block.locator("a")).to_have_attribute("href",repo_url)
            expect(block.locator("a")).to_have_text(repo_url)
            expect(block.locator("button.inline-mention")).to_have_count(2)
            expect(block).not_to_contain_text("#ac-seat-")
        click("Markdown 预览")
        verify_url_mentions(page.locator(".md-preview"))
        click("继续编辑")
        with page.expect_response(lambda res: res.request.method == "POST" and res.url.endswith("/messages")) as event:
            chat.press("Control+Enter")
        assert len(event.value.json()["deliveries"]) == 2
        sent_seq=event.value.json()["message"]["seq"]
        sent=page.locator(".msg-row").filter(has=page.get_by_text(f"#{sent_seq:02d}",exact=True))
        verify_url_mentions(sent.locator(".msg-text"))
        data=event.value.request.post_data_json
        expect(chat).to_have_text("")
        chat.fill("给自己的备忘")
        with page.expect_response(lambda res: res.request.method == "POST" and res.url.endswith("/messages")) as note:
            chat.press("Control+Enter")
        assert note.value.json()["deliveries"]==[]
        assert "audience" not in data and "visibleToMemberIds" not in data
        assert len(note.value.json()["message"]["visibleTo"])>1
        page.locator('.msg-text button.inline-mention').first.click()
        expect(page.locator(".member-panel")).to_be_visible()
        page.locator(".member-panel").get_by_text("取消",exact=True).click()
        expect(chat).to_have_text("")
        expect(desk.locator(".rail-head",has_text="消息回执")).to_have_count(0)
        expect(page.locator(".delivery-bar").last.locator(".del-chip.published")).to_have_count(2)
        expect(page.locator(".delivery-bar").last.locator("button")).to_have_count(0)
        tab("审批中心")
        page.once("dialog", lambda d: d.accept())
        with page.expect_response(lambda r: r.url.endswith("/resolve")) as approval:
            click("拒绝")
        assert approval.value.ok
        tab("设置")
        page.locator(".room-item:visible").filter(has_text="检查更新").click()
        updates=page.locator(".update-settings")
        current=json.loads((ROOT/'package.json').read_text())['version']
        expect(updates).to_contain_text("v"+current)
        expect(updates).to_contain_text("当前版本高于")
        notice=page.locator(".title-update")
        expect(notice).to_have_count(0)
        update_requests=[]
        def update_fixture(route):
            req=route.request
            if req.method=="POST":
                update_requests.append(req.post_data_json)
            data=dict(current=current,latest="8.10.0",relation="newer",size=32000000,desktop=True,
                      notes="## 更新测试\n- **已验签**\n\n![hidden](https://example.invalid/image)",phase="idle")
            if len(update_requests)==2:
                data.update(phase="queued" if req.method=="POST" else "failed",error="更新包校验失败" if req.method=="GET" else "")
            route.fulfill(json=data)
        page.route("**/v1/updates", update_fixture)
        updates.get_by_role("button",name="检查更新").click()
        expect(updates.locator('strong').filter(has_text='已验签')).to_be_visible()
        expect(updates.locator('img')).to_have_count(0)
        expect(updates).to_contain_text("v8.10.0")
        expect(notice).to_be_visible()
        click("群聊偏好")
        notice.click()
        expect(updates).to_be_visible()
        updates.get_by_role("button",name="一键更新并重启").click()
        expect(updates.get_by_role("alert")).to_contain_text("校验失败")
        assert update_requests==[dict(action="check"),dict(action="install",version="8.10.0")]
        page.unroute("**/v1/updates", update_fixture)
        click("群聊偏好")
        default_limit=page.get_by_label("默认发言上限",exact=True)
        expect(default_limit).to_have_value("20")
        default_limit.fill("35")
        page.get_by_role("button",name="保存默认发言上限").click()
        expect(page.get_by_text("默认发言上限已保存")).to_be_visible()
        page.get_by_label("最近消息条数").fill("8")
        click("保存上下文设置")
        expect(page.get_by_text("已保存，下次投递生效")).to_be_visible()
        click("数据与隐私")
        with page.expect_download() as export:
            click("导出运行诊断")
        measurements=json.loads(export.value.path().read_text(encoding="utf8"))["measurements"]
        assert measurements and all(set(row)=={"at","stage","product","ms","outcome","category"} for row in measurements)
        click("预览可清理目录")
        expect(page.get_by_text("可清理 0 项",exact=True)).to_be_visible()
        click("群聊偏好")
        expect(page.get_by_label("最近消息条数")).to_have_value("8")
        expect(default_limit).to_have_value("35")
        default_limit.fill("20")
        page.get_by_role("button",name="保存默认发言上限").click()
        expect(page.get_by_text("默认发言上限已保存")).to_be_visible()
        click("返回")
        expect(page.locator(".page-header h1:visible")).to_have_text("审批中心")
        tab("设置")
        expect(page.get_by_text("Kimi Code (mock-", exact=False).first).to_be_visible()
        tab("成员库")
        page.locator(".row-item").filter(has_text="kimi-code").get_by_role("button").click()
        click("带着选择建新群")
        page.get_by_role("textbox",name="群名称").fill("回归测试群")
        click("创建讨论群")
        expect(page.locator(".room-item.active:visible")).to_contain_text("回归测试群")
        tab("群聊")
        folder_editor=page.locator("dialog.project-folders")
        page.evaluate("""() => {
          const listeners = new Set();
          window.chrome.webview={
            addEventListener:(_,cb)=>listeners.add(cb), removeEventListener:(_,cb)=>listeners.delete(cb),
            postMessage:cmd=>{
              const data=cmd==='folders:probe'?{type:'folders:available'}:{type:'folders:result',...window.pickResult};
              if(cmd==='folders:pick') window.picked=true;
              for (const cb of listeners) cb({data});
            }
          };
        }""")
        page.evaluate("window.pickResult={paths:[]}")
        page.get_by_title("新增项目").click()
        folder_editor.get_by_placeholder("项目名称").fill("取消选择")
        folder_editor.locator(".choose-folder").click()
        assert page.evaluate("window.picked")
        expect(folder_editor.get_by_role("button",name="创建项目",exact=True)).to_be_disabled()
        expect(folder_editor.locator("li")).to_have_count(0)
        first, second = r"C:\demo\甲 项目", r"C:\demo\乙 项目"
        def pick_result(result, expected):
            page.evaluate("result=>window.pickResult=result", result)
            folder_editor.locator(".choose-folder").click()
            expect(folder_editor.locator("li span[title]")).to_have_text(expected)
            expect(folder_editor.locator("li").first).to_contain_text("主目录")
        pick_result({"paths":[first,second]}, [first,second])
        pick_result({"paths":[]}, [first,second])
        pick_result({"paths":[second,first]}, [first,second])
        pick_result({"path":r"C:\demo\旧版"}, [first,second,r"C:\demo\旧版"])
        name_field=folder_editor.locator(".project-name input")
        expect(name_field).to_have_value("取消选择")
        name_field.fill("")
        expect(name_field).to_have_attribute("placeholder","甲 项目")
        folder_editor.get_by_role("button",name="设为主目录 "+second,exact=True).click()
        expect(name_field).to_have_attribute("placeholder","乙 项目")
        name_field.fill("自定义项目名")
        folder_editor.get_by_role("button",name="移除 "+second,exact=True).click()
        expect(name_field).to_have_value("自定义项目名")
        name_field.fill("")
        expect(name_field).to_have_attribute("placeholder","甲 项目")
        folder_editor.get_by_role("button",name="创建项目",exact=True).click()
        expect(page.get_by_title("项目「甲 项目」更多操作")).to_be_visible()
        page.evaluate("delete window.chrome.webview")
        page.get_by_title("新增项目").click()
        folder_editor.get_by_label("文件夹绝对路径",exact=True).fill('"C:\\demo\\手动目录\\"')
        expect(name_field).to_have_attribute("placeholder","手动目录")
        folder_editor.get_by_role("button",name="创建项目",exact=True).click()
        expect(page.get_by_title("项目「手动目录」更多操作")).to_be_visible()
        def add_folder(path):
            folder_editor.get_by_label("文件夹绝对路径",exact=True).fill(path)
            folder_editor.get_by_role("button",name="添加",exact=True).click()
        def create_project(name,*folders):
            page.get_by_title("新增项目").click()
            folder_editor.get_by_placeholder("项目名称").fill(name)
            create=folder_editor.get_by_role("button",name="创建项目",exact=True)
            expect(create).to_be_disabled()
            for path in folders:
                add_folder(path)
            create.click()
            expect(folder_editor).to_have_count(0)
            expect(page.get_by_title(f"项目「{name}」更多操作")).to_be_visible()
        create_project("空项目",r"C:\demo\attachments")
        page.get_by_title("在空项目新建群聊").click()
        expect(page.locator(".modal-box select")).to_have_value("空项目")
        page.get_by_role("textbox",name="群名称").fill("附件测试")
        click("创建讨论群")
        expect(page.locator(".room-item.active:visible")).to_contain_text("附件测试")
        page.get_by_role("button",name="空项目",exact=False).first.click()
        expect(page.locator(".room-item.active:visible")).to_have_count(0)
        page.locator(".folder strong",has_text="空项目").click()
        click("邀请成员")
        page.locator(".people input[type=checkbox]:not([role=switch])").first.check()
        click("加入本群 · 1")
        page.locator(".person button").first.click()
        click("模型与思考深度")
        page.locator(".settings-form select").first.select_option(index=1)
        page.locator(".settings-form select").last.select_option("high")
        click("保存设置")
        expect(page.locator(".seat-model").first).to_contain_text("high")
        import base64
        image=base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        expect(page.locator(".room-overview h1")).to_have_text("附件测试")
        expect(page.locator(".room-budget span")).to_have_text("20 / 20 次")
        expect(page.locator(".rail-head .invite-inline")).to_be_visible()
        person=page.locator(".person button").first
        person.click()
        panel=page.locator(".member-panel")
        box=panel.bounding_box()
        assert 0<box['x']<person.bounding_box()['x'] and box['x']+box['width']<1440
        click("头像")
        panel.get_by_role("button",name="首字").click()
        click("资料")
        panel.get_by_label("设为本群管理员").check()
        click("保存")
        expect(page.locator(".person .seat-icon")).not_to_have_text("")
        expect(page.locator(".person .seat-model")).to_contain_text("管理员")
        person.click()
        click("头像")
        page.locator(".upload-avatar input").set_input_files({"name":"avatar.png","mimeType":"image/png","buffer":image})
        expect(page.locator(".member-panel header img")).to_be_visible()
        click("权限")
        page.locator(".member-panel select").select_option("reply")
        exports.uncheck()
        click("保存")
        expect(page.locator(".person .seat-icon img")).to_be_visible()
        person.click()
        click("权限")
        expect(panel.locator("select")).to_have_value("reply")
        expect(exports).not_to_be_checked()
        expect(native).to_be_enabled()
        expect(native).to_be_checked()
        page.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        # Fixed VP8 sample avoids depending on live canvas capture timing in headless Chrome.
        video=(ROOT/'tests/fixtures/video-32x32.webm').read_bytes()
        def drop_files(names):
            data=page.evaluate_handle("""names=>{
              const d=new DataTransfer()
              for(const n of names)d.items.add(new File(['test'],n,{type:'text/plain'}))
              return d
            }""",names)
            try:
                chat.dispatch_event("dragover",{"dataTransfer":data})
                expect(page.locator(".content-pane[data-drop]")).to_have_count(1)
                chat.dispatch_event("drop",{"dataTransfer":data})
                expect(page.locator(".content-pane[data-drop]")).to_have_count(0)
            finally:
                data.dispose()
        long_name='超长文件名-'+'abc'*30+'.txt'
        chat.fill("草稿不丢")
        drop_files([long_name,"第二份.txt"])
        expect(chat).to_have_text("草稿不丢")
        expect(page.locator(".draft-file")).to_have_count(2)
        pick=page.locator(".composer-targets .pick").bounding_box()
        preview=page.locator(".composer-targets .md-switch").bounding_box()
        assert abs(pick["y"]+pick["height"]/2-preview["y"]-preview["height"]/2)<2
        first=page.locator(".draft-file").first
        first.hover()
        remove=page.get_by_role("button",name="移除附件 "+long_name)
        expect(remove).to_have_css("opacity","1")
        assert remove.bounding_box()["x"]+remove.bounding_box()["width"]<=first.bounding_box()["x"]+first.bounding_box()["width"]
        remove.click()
        drop_files(["a","b","c","d","e","f"])
        expect(page.locator(".error-banner")).to_contain_text("最多 6")
        expect(page.locator(".draft-file")).to_have_count(1)
        page.get_by_role("button",name="移除附件 第二份.txt").press("Enter")
        expect(page.locator(".draft-file")).to_have_count(0)
        chat.fill("")
        def paste_image(text):
            return chat.evaluate("""(el,text)=>{
              const d=new DataTransfer();
              d.items.add(new File(['snapshot'],'image.png',{type:'image/png'}));
              if(text)d.setData('text/plain',text);
              return el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))
            }""", text)
        assert paste_image("a\tb")
        expect(page.locator(".draft-file")).to_have_count(0)
        assert not paste_image("")
        expect(page.locator(".draft-file")).to_have_count(1)
        assert not paste_image("")
        expect(page.locator(".draft-file")).to_have_count(2)
        for name in ["image.png","image-1.png"]:
            page.get_by_role("button",name="移除附件 "+name).press("Enter")
        expect(page.locator(".draft-file")).to_have_count(0)
        page.locator(".pick input").set_input_files([
          {"name":"图.png","mimeType":"image/png","buffer":image},
          {"name":"片.webm","mimeType":"video/webm","buffer":video},
          {"name":"运单.pdf","mimeType":"application/pdf","buffer":b"%PDF-1.4\n%%EOF"}])
        drop_files(["示例.txt",long_name])
        chat.press("Control+Enter")
        expect(page.locator(".media-item")).to_have_count(5)
        page.locator(".preview img").click()
        expect(page.locator("dialog[open]")).to_be_visible()
        page.keyboard.press("Escape")
        page.locator(".media-item").nth(1).scroll_into_view_if_needed()
        page.wait_for_function("document.querySelector('video')?.videoWidth===32")
        # A preview, a long filename or a shorter copy confirmation must not move the action column.
        items=page.locator(".media-item")
        def copy_column():
            offsets=items.evaluate_all("""rows=>rows.map(row=>{
              const copy=row.querySelector('.media-copy')
              if(row.scrollWidth>row.clientWidth || !copy)throw Error("attachment layout overflow or missing action")
              return copy.getBoundingClientRect().left-row.getBoundingClientRect().left
            })""")
            assert max(offsets)-min(offsets)<1,offsets
            return offsets[0]
        column=copy_column()
        page.evaluate("""()=>Object.defineProperty(navigator,'clipboard',{
          configurable:true,value:{writeText:async path=>{window.copiedPath=path}}
        })""")
        try:
            action=items.nth(2).get_by_role("button",name="复制路径")
            action.click()
            expect(items.nth(2)).to_contain_text("已复制")
            assert page.evaluate("window.copiedPath").endswith("运单.pdf")
            assert copy_column()==column
        finally:
            page.evaluate("()=>{delete navigator.clipboard;delete window.copiedPath}")
        page.set_viewport_size({"width":375,"height":720})
        assert copy_column()<column
        page.set_viewport_size({"width":1440,"height":950})
        page.locator(".media-item button",has_text="示例.txt").click()
        viewer=page.locator(".attachment-viewer")
        expect(viewer.locator("code")).to_have_text("test")
        page.keyboard.press("Escape")
        expect(viewer).to_have_count(0)
        page.reload()
        enter_demo()
        page.locator(".room-item").filter(has_text="附件测试").click()
        expect(page.locator(".media-item")).to_have_count(5)
        copy_column()
        expect(page.locator(".seat-model").first).to_contain_text("high")
        expect(page.locator(".person .seat-icon img")).to_be_visible()
        svg=b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle r="10"/></svg>'
        page.locator(".pick input").set_input_files([
          {"name":"safe.svg","mimeType":"image/svg+xml","buffer":svg},
          {"name":"bad.svg","mimeType":"image/svg+xml","buffer":svg.replace(b'<circle',b'<circle onload="alert(1)"')}])
        chat.press("Control+Enter")
        expect(page.locator('.preview img[alt="safe.svg"]')).to_be_visible()
        expect(page.locator(".media-item").last).to_contain_text("无法预览")
        import io, zipfile
        doc=io.BytesIO()
        with zipfile.ZipFile(doc,'w') as z:
            z.writestr("word/document.xml",'<w:document xmlns:w="urn:word"><w:p><w:t>Review document</w:t></w:p></w:document>')
        paper=browser.new_page()
        paper.set_content("<h1>Sample</h1>")
        pdf=paper.pdf()
        paper.close()
        rich_md=r"""
```mermaid
flowchart TD
 UI["交互层\n导入选轨 · 进度监控"] <--> SCH["本地调度器"]
 SCH --> W1 & W2 & W3 & W4
 W1 & W2 & W3 & W4 --> DB[("SQLite 项目库")]
```

能量 $E=mc^2$ 和 \(a+b\)

$$
\int_0^1 x^2\,dx=\frac{1}{3}
$$

\[\sum_{i=1}^{n}i\]

$$x^2+y^2=r^2$$
"""
        def verify_rich(root):
            graph=root.locator(".diagram-image img")
            expect(graph).to_be_visible()
            assert graph.evaluate("async el=>{await el.decode();return el.naturalWidth>100&&el.naturalHeight>100}")
            expect(root.locator(".katex")).to_have_count(5)
            expect(root.locator(".katex-display")).to_have_count(3)
        previews={
          "方案.md":("# 方案正文\n\n**加粗**\n"+rich_md).encode(),
          "字幕.csv":"时间,字幕\n00:01,第一句".encode(),
          "版面.html":b"<h1>HTML Content</h1><script>document.body.innerHTML='bad'</script>",
          "文档.docx":doc.getvalue(),"示例.pdf":pdf,"程序.exe":b"MZ"
        }
        page.locator(".pick input").set_input_files([{"name":name,"mimeType":"application/octet-stream","buffer":content} for name,content in previews.items()])
        chat.press("Control+Enter")
        for name in previews:
            page.locator(".media-open",has_text=name).click()
            if name.endswith(".exe"):
                if page.evaluate("typeof window.chrome?.webview==='undefined'"):
                    expect(viewer).to_contain_text("本地应用")
                    page.keyboard.press("Escape")
                continue
            expect(viewer).to_be_visible()
            if name.endswith(".md"):
                expect(viewer.locator("h1")).to_have_text("方案正文")
                verify_rich(viewer)
                viewer.locator(".diagram-image").click()
                zoom=viewer.locator(".diagram-dialog[open]")
                zoom.get_by_role("button",name="放大",exact=True).click()
                expect(zoom).to_contain_text("125%")
                page.keyboard.press("Escape")
                expect(zoom).to_have_count(0)
                expect(viewer).to_be_visible()
                viewer.locator(".md-diagram figcaption").get_by_text("源码",exact=True).click()
                expect(viewer.locator(".md-diagram pre")).to_contain_text("W1 & W2 & W3")
                viewer.locator(".viewer-box>header").get_by_text("源码",exact=True).click()
                expect(viewer.locator("code")).to_contain_text("**加粗**")
            if name.endswith(".csv"):
                expect(viewer.locator("table")).to_contain_text("第一句")
            if name.endswith(".html"):
                expect(viewer.frame_locator("iframe").locator("h1")).to_have_text("HTML Content")
            if name.endswith(".docx"):
                expect(viewer.locator("article")).to_have_text("Review document")
            if name.endswith(".pdf"):
                expect(viewer.locator("canvas")).to_be_visible()
                page.wait_for_function("document.querySelector('.attachment-viewer canvas')?.width>320")
            page.keyboard.press("Escape")
            expect(viewer).to_have_count(0)
        chat.fill(rich_md)
        verify_rich(page.locator(".draft-live"))
        click("实时预览")
        expect(page.locator(".draft-live")).to_have_count(0)
        click("实时预览")
        click("Markdown 预览")
        verify_rich(page.locator(".md-preview"))
        click("继续编辑")
        expect(chat).to_have_text(rich_md)
        chat.press("Control+Enter")
        verify_rich(page.locator(".msg-text").filter(has_text="能量").last)
        chat.fill(r"""```mermaid
sequenceDiagram
    A->>B: 消息
```

```mermaid
invalid diagram
```

```math
\frac{a}{b}
```

`$x$` 和 `\(a\)` 以及 `@你`

$\includegraphics{https://example.invalid/tracker.png}$""")
        draft_view=page.locator(".draft-live")
        expect(draft_view.locator(".diagram-image img")).to_have_count(1)
        assert draft_view.locator(".diagram-image img").evaluate("async el=>{await el.decode();return el.naturalWidth>0}")
        expect(draft_view).to_contain_text("图表解析失败")
        expect(draft_view.locator("pre")).to_contain_text("invalid diagram")
        expect(draft_view.locator(".katex-display")).to_have_count(1)
        expect(draft_view.locator("img")).to_have_count(2) # diagram and its zoom view only
        expect(draft_view.locator("code").filter(has_text=r"\(a\)")).to_have_count(1)
        expect(draft_view.locator("code").filter(has_text="@你")).to_have_attribute("title","代码中的 @ 只显示文字，不会通知成员。")
        md = "**粗体**\n\n|a|b|\n|---|---|\n|1|2|\n\n```js\nconst x = 1\n```\n\n![pic](https://example.org/img) [x](javascript:alert) <img src=x>"
        chat.fill(md)
        click("Markdown 预览")
        for target in [".md-preview", ".msg-text"]:
            if target == ".msg-text":
                page.locator(".md-preview").press("Escape")
                expect(chat).to_have_text(md)
                chat.press("Control+Enter")
            rendered = page.locator(target+" .markdown").filter(has_text="粗体").last
            expect(rendered.locator("strong")).to_have_text("粗体")
            expect(rendered.locator("td")).to_have_count(2)
            expect(rendered.locator("pre code")).to_contain_text("const x")
            expect(rendered.locator("img, a")).to_have_count(0)
        expect(chat).to_have_text("")
        composer=page.locator(".composer")
        for height in ("","112px"):
            chat.evaluate("(el,h)=>el.style.height=h",height)
            size=composer.bounding_box()["height"]
            click("Markdown 预览")
            expect(page.locator(".md-preview")).to_be_visible()
            assert composer.bounding_box()["height"]==size
            click("继续编辑")
            expect(chat).to_be_visible()
            assert composer.bounding_box()["height"]==size
        chat.evaluate("el=>el.style.height=''")
        menu=page.locator(".entry-menu")
        def choose(label):
            menu.get_by_role("button",name=label,exact=True).click()
        def manage(kind,name,action):
            if kind=="群聊":
                page.locator(".room-row").filter(has_text=name).hover()
            page.get_by_title(f"{kind}「{name}」更多操作").click()
            expect(menu).to_be_visible()
            lefts=menu.locator(":scope > button > svg:first-child").evaluate_all(
                "icons => icons.map(icon=>icon.getBoundingClientRect().left)")
            assert lefts and max(lefts)-min(lefts)<1, lefts
            choose(action)
        def copy_item(name,key):
            page.evaluate("""()=>{window.roomCopy=null;Object.defineProperty(navigator,'clipboard',{
                configurable:true,value:{writeText:async text=>{window.roomCopy=text}}})}""")
            try:
                page.locator(".room-row").filter(has_text=name).hover()
                page.get_by_title(f"群聊「{name}」更多操作").click()
                expect(menu.locator("kbd")).to_have_text(["L","M","D"])
                if len(key)==1:
                    page.keyboard.press(key)
                else:
                    choose(key)
                expect(menu).to_have_count(0)
                return page.evaluate("window.roomCopy")
            finally:
                page.evaluate("()=>{delete navigator.clipboard;delete window.roomCopy}")
        def rename(kind,name,new_name):
            manage(kind,name,"重命名")
            menu.locator("input").fill(new_name)
            choose("保存")
            expect(menu).to_have_count(0)
        page.get_by_title("项目「默认项目」更多操作").click()
        expect(menu).to_be_visible()
        expect(menu.get_by_role("button",name="编辑文件夹")).to_have_count(0)
        expect(menu.locator("kbd")).to_have_count(0)
        page.keyboard.press("Escape")
        old,shared,docs=r"C:\demo\旧目录",r"C:\demo\shared",r"C:\demo\docs"
        create_project("管理测试",old,shared)
        rename("项目","管理测试","移动目标")
        manage("项目","移动目标","编辑文件夹")
        paths=folder_editor.locator("li > span")
        expect(paths).to_have_text([old,shared])
        folder_editor.get_by_role("button",name="设为主目录 "+shared,exact=True).click()
        expect(paths).to_have_text([shared,old])
        folder_editor.get_by_role("button",name="移除 "+old,exact=True).click()
        add_folder(docs)
        expect(paths).to_have_text([shared,docs])
        folder_editor.get_by_role("button",name="保存",exact=True).click()
        expect(folder_editor).to_have_count(0)
        manage("项目","移动目标","置顶")
        expect(page.locator(".project-row strong").first).to_have_text("移动目标")
        page.get_by_title("在移动目标新建群聊").click()
        page.get_by_role("textbox",name="群名称").fill("临时群")
        click("创建讨论群")
        expect(page.locator(".room-overview h1")).to_have_text("临时群")
        chat.fill("保留当前群草稿")
        assert copy_item("临时群","d")==shared
        markdown=copy_item("材质工具开发","复制为 Markdown")
        assert markdown.startswith("# 材质工具开发") and markdown.index("page-test-1\n")<markdown.index("page-test-115")
        link=copy_item("材质工具开发","l")
        assert link==url.rstrip("/")+"/#room/demo/room_demo_mat",link
        expect(chat).to_have_text("保留当前群草稿")
        chat.fill("")
        expect(page.locator(".room-overview h1")).to_have_text("临时群")
        click("邀请成员")
        click("新建对话")
        session=page.locator(".new-session")
        session.get_by_text("2 个源文件夹",exact=True).click()
        expect(session.locator("details div")).to_contain_text([shared,docs])
        session.get_by_role("combobox",name="Agent",exact=True).select_option("opencode")
        model=session.get_by_role("combobox",name="模型",exact=True)
        effort=session.get_by_role("combobox",name="推理强度",exact=True)
        model.select_option("模拟 · 标准")
        effort.select_option("low")
        model.select_option("模拟 · 快速")
        expect(effort).to_have_value("")
        effort.select_option("high")
        session.get_by_role("textbox",name="对话名称").fill("新建测试成员")
        session.get_by_role("textbox",name="角色说明").fill("负责验证")
        click("保存为角色模板")
        expect(session.get_by_role("status")).to_contain_text("已保存")
        with page.expect_response(lambda r:r.url.endswith("/new-session") and r.request.method=="POST") as created:
            click("创建并加入本群")
        assert created.value.ok
        assert created.value.request.post_data_json["folders"]==[shared,docs]
        expect(page.locator(".person")).to_have_count(1)
        expect(page.locator(".seat-name strong")).to_have_text("新建测试成员")
        expect(page.locator(".seat-name")).to_contain_text("opencode")
        expect(page.locator(".seat-model")).to_contain_text("模拟 · 快速")
        expect(page.locator(".seat-model")).to_contain_text("high")
        rename("群聊","临时群","移动测试群")
        manage("群聊","移动测试群","置顶")
        row=page.locator(".room-row").filter(has_text="移动测试群")
        expect(row.locator(".pin-mark")).to_be_visible()
        assert row.bounding_box()["height"]==38
        target=page.locator(".project-row strong").filter(has_text="默认项目")
        target.click()
        row.locator(".room-item").drag_to(target)
        expect(page.locator(".room-context span").first).to_have_text("默认项目")
        expect(row.locator(".pin-mark")).to_be_visible()
        manage("群聊","移动测试群","移动到项目")
        choose("移动目标")
        expect(page.locator(".room-context span").first).to_have_text("移动目标")
        dialog=page.get_by_role("dialog",name="删除项目",exact=True)
        cancel=dialog.get_by_role("button",name="取消",exact=True)
        keep=dialog.get_by_role("button",name="仅删除项目",exact=True)
        remove_all=dialog.get_by_role("button",name="删除项目及全部群聊",exact=True)
        manage("项目","移动目标","删除项目")
        expect(cancel).to_be_focused()
        expect(dialog).to_contain_text("1 个群聊")
        expect(remove_all).to_be_visible()
        cancel.click()
        expect(dialog).to_have_count(0)
        expect(page.locator(".room-context span").first).to_have_text("移动目标")
        manage("项目","移动目标","删除项目")
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(page.get_by_title("项目「移动目标」更多操作")).to_be_focused()
        manage("项目","移动目标","删除项目")
        keep.click()
        expect(page.locator(".room-context span").first).to_have_text("默认项目")
        manage("群聊","移动测试群","删除群聊")
        choose("确认删除")
        expect(row).to_have_count(0)
        expect(page.locator(".room-overview h1")).to_be_visible()
        create_project("批量测试",r"C:\demo\batch")
        manage("项目","批量测试","删除项目")
        expect(remove_all).to_have_count(0)
        cancel.click()
        for group in ["临时甲","临时乙"]:
            page.get_by_title("在批量测试新建群聊").click()
            page.get_by_role("textbox",name="群名称").fill(group)
            if group=="临时甲":
                page.locator(".role-templates input").check()
            click("创建讨论群")
            if group=="临时甲":
                expect(page.get_by_role("dialog",name="角色入群结果")).to_contain_text("已加入")
                click("完成")
                expect(page.locator(".seat-name strong")).to_have_text("新建测试成员")
                expect(page.locator(".seat-model")).to_contain_text("high")
            expect(page.locator(".room-overview h1")).to_have_text(group)
        manage("项目","批量测试","删除项目")
        expect(dialog).to_contain_text("2 个群聊")
        remove_all.click()
        expect(dialog).to_have_count(0)
        expect(page.get_by_title("在批量测试新建群聊")).to_have_count(0)
        for group in ["临时甲","临时乙"]:
            expect(page.locator(".room-item").filter(has_text=group)).to_have_count(0)
        expect(page.locator(".room-item.active:visible")).to_have_count(1)
        page.set_viewport_size({"width":850,"height":850})
        click("群聊成员 ›")
        expect(page.locator(".people")).to_be_visible()
        page.locator(".rail-mask").click(position={"x":50,"y":120})
        page.set_viewport_size({"width":1440,"height":950})
        switch_workspace("返回真实工作区", "真实工作区")
        expect(page.locator(".room-item")).to_have_count(0)
        expect(back).to_be_disabled()
        expect(forward).to_be_disabled()
        expect(mode).to_contain_text("真实工作区")
        expect(page.locator(".window-controls")).to_have_count(0)
        page.add_init_script("""(()=>{
            const bridge=new EventTarget();
            window.commands=[];
            window.chrome.webview=bridge;
            bridge.postMessage=cmd=>{
              window.commands.push(cmd);
              if(cmd==='window:ready'||cmd==='window:toggle')
                bridge.dispatchEvent(new MessageEvent('message',{data:cmd==='window:ready'?'window:normal':'window:maximized'}));
            };
        })()""")
        page.reload()
        controls=page.locator(".window-controls")
        expect(controls).to_be_visible()
        brand=page.locator(".titlebar .brand")
        assert brand.evaluate("el => el.tabIndex === -1 && !el.matches('button, a, [role=button], [title]')")
        expect(brand).to_have_css("cursor","default")
        enter_demo()
        for section in ("成员库","审批中心","设置"):
            tab(section)
            back_to_chat=page.locator(".rail-return:visible")
            expect(back_to_chat).to_be_visible()
            for part in ("svg","span"):
                brand.locator(part).click()
                expect(brand).not_to_be_focused()
                expect(back_to_chat).to_be_visible()
            tab("群聊")
        for name in ("渲染管线优化","材质工具开发","项目架构评审"):
            page.locator(".room-row .room-item").filter(has_text=name).click()
            expect(page.locator(".room-overview h1")).to_have_text(name)
            expect(brand.locator("span")).to_have_css("text-decoration-line","none")
        for w in (2560,1440,1024,880):
            page.set_viewport_size({"width":w,"height":850})
            assert controls.bounding_box()["x"]+controls.bounding_box()["width"]==w
            assert page.locator(".signal-strip > svg").bounding_box()==dict(x=0,y=0,width=6,height=850)
            assert controls.bounding_box()["height"]==34
            assert page.locator(".room-overview").evaluate("el=>el.scrollWidth<=el.clientWidth")
        # A click on a caption button must not steal the next keystroke after restore.
        minimize=controls.get_by_label("最小化")
        close=controls.get_by_label("关闭并收至托盘")
        chat.fill("a")
        minimize.click()
        page.evaluate("chrome.webview.dispatchEvent(new MessageEvent('message',{data:'window:normal'}))")
        page.keyboard.press("b")
        expect(chat).to_be_focused()
        expect(chat).to_have_text("ab")
        controls.get_by_label("最大化").click()
        restore=controls.get_by_label("还原")
        expect(restore).to_be_visible()
        expect(chat).to_be_focused()
        close.click()
        expect(chat).to_be_focused()
        assert page.evaluate("commands.slice(-3)") == ["window:minimize","window:toggle","window:close"]

        # Keyboard navigation keeps a visible in-button cue without the global orange outline.
        page.mouse.move(320,230)
        restore.focus()
        page.keyboard.press("Shift+Tab")
        for button in (minimize,restore,close):
            expect(button).to_be_focused()
            assert button.evaluate("el=>el.matches(':focus-visible')")
            expect(button).to_have_css("outline-style","none")
            expect(button).to_have_css("background-color","rgb(107, 104, 98)")
            page.keyboard.press("Enter")
            if button is not close:
                page.keyboard.press("Tab")
        assert page.evaluate("commands.slice(-3)") == ["window:minimize","window:toggle","window:close"]
        page.set_viewport_size({"width":1440,"height":950})
        # Exercise both live composer actions against the in-memory demo fixture.
        # Never forward a submission to an actual agent.
        sent=[]
        dialogs=[]
        reviews=[]
        chips=[
            dict(id="del_test",nativeRequestId="del_test",targetDisplayName="小安",targetProduct="antigravity",
                 state="accepted",review="waiting",attemptCount=1),
            dict(id="del_read",nativeRequestId="del_read",targetDisplayName="已读成员",targetProduct="antigravity",
                 state="accepted",recipientRead=True,review="waiting",attemptCount=1),
            dict(id="del_past",targetDisplayName="旧任务",targetProduct="antigravity",review="check",
                 state="cancelled",reasonCode="topic_expired",errorText="topic_expired",attemptCount=1),
            dict(id="del_other",nativeRequestId="del_other",targetDisplayName="小林",targetProduct="codex",
                 state="published",attemptCount=1),
            dict(id="del_late",targetDisplayName="晚到成员",state="ambiguous",review="check",
                 candidateText="这是未发布的候选内容"),
            dict(id="del_lock",nativeRequestId="preflight-del_lock",targetDisplayName="只读成员",targetProduct="codex",
                 state="failed",review="check",reasonCode="codex_write",attemptCount=1),
            dict(id="del_cx",nativeRequestId="agent-chat-del_cx",targetDisplayName="重连成员",targetProduct="codex",
                 state="unknown_submit",review="check",attemptCount=1),
            dict(id="del_acp",targetDisplayName="离线成员",targetProduct="kimi-code",
                 state="unknown_submit",review="check",attemptCount=1)]
        for chip in chips:
            chip.update(roomId='room_demo_render',updatedAt='current')
        seats=[dict(memberId="seat_wait",displayName="轮候成员",order=1,status="reserved"),
               dict(memberId="seat_released",displayName="已退回成员",order=2,status="released")]
        watched=[]
        def live_composer(route):
            if route.request.method=="POST":
                sent.append(route.request.post_data_json)
                route.fulfill(json={"ok":True})
            else:
                response=route.fetch()
                data=response.json()
                data["room"].update(mode="live",status="active",budgetRemaining=10)
                if data["messages"]:
                    watched[:]=[data["messages"][-1]["id"]]
                    data["messages"][-1]["deliveries"]=chips
                    data["messages"][-1]["reservations"]=seats
                if watched and "watch=" in route.request.url:
                    data["deliveryUpdates"][watched[0]]=chips
                    data["reservationUpdates"][watched[0]]=seats
                route.fulfill(response=response,json=data)
        def review(route):
            delivery=route.request.url.split("/")[-2]
            chip=next(d for d in chips if d['id']==delivery)
            body=route.request.post_data_json
            assert body["state"]==chip["state"] and body["updatedAt"]=="current"
            reviews.append((delivery,body["action"]))
            if chip["state"]=="accepted":
                chip.update(state="cancelled",reasonCode="owner_closed",errorText="人工结束等待")
            chip.update(review="adopted" if body["action"]=="adopt" else "closed")
            route.fulfill(json={"ok":True})
        def worktrees(route):
            if route.request.method=="GET":
                return route.fulfill(json={"items":[]})
            body=route.request.post_data_json
            assert body["memberId"] and body["action"]=="create" and body["allowed"]=="src/main.ts"
            route.fulfill(json={"tree":dict(id="tree1",base="abc123",member_id=body["memberId"],folder="E:/sample-tree",
                repo=body["repo"],allowed=body["allowed"],valid=False,archived=0,diff="",version="v1")})
        page.route("**/v1/rooms/room_demo_render/worktrees",worktrees)
        page.route("**/v1/rooms/room_demo_render/messages*",live_composer)
        page.route("**/v1/rooms/room_demo_render/deliveries/*/review",review)
        with page.expect_response(lambda r:"/room_demo_render/messages?" in r.url):
            page.locator(".room-row .room-item").filter(has_text="渲染管线优化").click()
        expect(page.locator(".desk .rail-head",has_text="消息回执")).to_have_count(0)
        page.locator(".desk .rail-head",has_text="隔离工作树").click()
        click("新建工作树")
        tree=page.get_by_role("dialog",name="隔离工作树")
        repo=tree.get_by_placeholder("本机 Git 仓库绝对路径")
        if repo.count():
            repo.fill("E:/example")
        tree.get_by_label("允许写入的文件").fill("src/main.ts")
        tree.get_by_text("创建工作树",exact=True).click()
        expect(tree.get_by_label("工作树路径")).to_have_value("E:/sample-tree")
        expect(tree.get_by_text("验证补丁",exact=True)).to_be_disabled()
        tree.get_by_text("关闭",exact=True).click()
        retry=page.get_by_role("button",name="再次通知 小安")
        expect(retry).to_have_count(0)
        panel=page.locator(".delivery-panel")
        status=page.locator(".del-chip",has_text="小安")
        read=page.locator(".del-chip",has_text="已读成员")
        expired=page.locator(".del-chip",has_text="旧任务")
        late=page.locator(".del-chip",has_text="晚到成员")
        reconnect=page.locator(".del-chip",has_text="重连成员")
        waiting=page.locator(".del-chip",has_text="轮候成员")
        expect(waiting).to_have_text("@轮候成员 · 等待发言")
        expect(page.locator("button.del-chip",has_text="轮候成员")).to_have_count(0)
        expect(page.locator(".del-chip.released",has_text="已退回成员")).to_have_text("@已退回成员 · 未投递")
        expect(reconnect).to_have_text("@重连成员 · 等待同步")
        expect(reconnect).to_have_attribute("title","正在自动核对原会话。确认后会更新状态或收取最终回复，无需重发。")
        expect(page.locator(".del-chip",has_text="离线成员")).to_have_text("@离线成员 · 回传中断")
        reconnect.click()
        expect(panel.get_by_text("重试发送")).to_have_count(0)
        page.keyboard.press("Escape")
        def retry_submit(route):
            assert route.request.post_data_json=={"updatedAt":"current"}
            next(c for c in chips if c["id"]=="del_lock").update(state="queued_not_woken",reasonCode="queued",review="waiting",nativeRequestId=None,attemptCount=0)
            route.fulfill(json={"ok":True})
        page.route("**/v1/deliveries/del_lock/retry-submit",retry_submit)
        locked=page.locator(".del-chip",has_text="只读成员")
        expect(locked).to_contain_text("未发送 · 无法写入")
        locked.click()
        panel.get_by_role("button",name="重试发送").click()
        expect(locked).to_contain_text("排队中")
        next(chip for chip in chips if chip["id"]=="del_cx").update(state="running",review="waiting")
        expect(read).to_have_text("@已读成员 · 已读待回复")
        expect(expired).to_have_text("@旧任务 · 等待超时")
        expect(status).to_have_attribute("title","通知已发给 Antigravity，尚未收到回复。")
        bounds=[el.bounding_box() for el in (status,read,page.locator(".del-chip",has_text="小林"))]
        assert all(b["height"]==24 for b in bounds),bounds
        read.click()
        expect(panel).to_contain_text("原会话已读取")
        expect(retry).to_have_count(0)
        page.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        seats.pop(0)
        chips.insert(1,dict(id="del_pass",targetMemberId="seat_wait",targetDisplayName="轮候成员",
                            state="cancelled",reasonCode="passed",attemptCount=1))
        read.click()
        page.once("dialog",lambda d:d.accept())
        panel.get_by_role("button",name="结束等待").click()
        expect(read).to_have_text("@已读成员 · 已停止等待")
        expect(waiting).to_have_text("@轮候成员 · 已跳过")
        expect(waiting).to_have_class("del-chip passed")
        expect(waiting).to_have_attribute("title","该成员已收到消息，选择本轮不发言。")
        expect(reconnect).to_have_text("@重连成员 · 执行中")
        expired.click()
        page.once("dialog",lambda d:d.accept())
        panel.get_by_role("button",name="标记已核对").click()
        expect(expired).to_have_text("@旧任务 · 已核对")
        late.click()
        expect(panel).to_contain_text("这是未发布的候选内容")
        page.once("dialog",lambda d:d.accept())
        panel.get_by_role("button",name="收录文本").click()
        expect(late).to_have_text("@晚到成员 · 已收录")
        assert reviews==[("del_read","close"),("del_past","close"),("del_late","adopt")]
        page.on("dialog",lambda d:(dialogs.append(d.message),d.dismiss()))
        status.click()
        expect(retry).to_be_visible()
        assert not dialogs
        retry.click()
        assert len(dialogs)==1 and "小安" in dialogs[0] and "del_test" not in dialogs[0]
        dialogs.clear()
        status.click()
        expect(panel).to_have_count(0)
        for shortcut in (False,True):
            chat.fill("")
            chat.press_sequentially("@")
            pop.locator("button").filter(has_text="审查").first.click()
            page.keyboard.insert_text("请生成一张图片")
            expect(page.locator(".composer")).not_to_contain_text("原生产物")
            delivery_mode=page.get_by_label("对方忙时")
            expect(delivery_mode).to_have_value("queue")
            if not shortcut:
                delivery_mode.select_option("steer")
            with page.expect_response(lambda r:r.url.endswith("/messages") and r.request.method=="POST"):
                if shortcut:
                    chat.press("Control+Enter")
                else:
                    page.locator(".composer-right .btn-primary").click()
            expect(chat).to_have_text("")
        assert not dialogs and len(sent)==2
        assert [r["deliveryMode"] for r in sent]==["steer","queue"]
        assert all(r["inline"] and r["mentions"] and "confirmedPreview" not in r and "nativeOutput" not in r for r in sent)
        # Tray mention from another workspace opens the live room at the specified message.
        target=page.evaluate("""async()=>{
          const {token}=await (await fetch('/v1/bootstrap')).json();
          const post=async(path,body)=>(await fetch(path,{method:'POST',
            headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)})).json();
          const {room}=await post('/v1/rooms',{name:'桌面通知测试',mode:'live',bindingIds:[]});
          const {message}=await post('/v1/rooms/'+room.id+'/messages',{mode:'post_only',text:'定位到此消息'});
          return {type:'chat:mention',roomId:room.id,messageId:message.id};
        }""")
        with page.expect_response(lambda r:'aroundId='+target['messageId'] in r.url):
            page.evaluate("data=>chrome.webview.dispatchEvent(new MessageEvent('message',{data}))",target)
        expect(mode).to_contain_text("真实工作区")
        expect(page.locator(".room-overview h1")).to_have_text("桌面通知测试")
        expect(page.get_by_text("定位到此消息",exact=True).first).to_be_visible()
        page.evaluate("chrome.webview.dispatchEvent(new MessageEvent('message',{data:{type:'chat:links'}}))")
        assert copy_item("桌面通知测试","复制深度链接")=="agent-chat://room/live/"+target["roomId"]
        assert "定位到此消息" in copy_item("桌面通知测试","m")
        page.evaluate("data=>chrome.webview.dispatchEvent(new MessageEvent('message',{data}))",
                      dict(type="chat:room",mode="demo",roomId="room_demo_render"))
        expect(page.locator(".room-overview h1")).to_have_text("渲染管线优化")
        page.goto(link)
        expect(page.locator(".room-overview h1")).to_have_text("材质工具开发")
        page.goto("about:blank")
        page.goto(link)
        expect(page.locator(".room-overview h1")).to_have_text("材质工具开发")
        page.evaluate("location.hash='room/demo/room_deleted'")
        expect(page.get_by_text("群聊不存在或已删除",exact=True)).to_be_visible()
        expect(page.locator(".room-overview h1")).to_have_text("材质工具开发")
        assert not errors, errors
        browser.close()

if __name__ == "__main__":
    hidden = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with tempfile.TemporaryDirectory() as out:
        subprocess.run(["node", ROOT / "node_modules/vite/bin/vite.js", "build", "--outDir", out],
                       cwd=ROOT / "apps/web", check=True, creationflags=hidden)
        with subprocess.Popen(["node", "--input-type=module", "-e", SERVER, out],
                              cwd=ROOT, stdout=subprocess.PIPE, stdin=subprocess.PIPE, text=True, creationflags=hidden) as server:
            try:
                verify(server.stdout.readline().strip(), server.stdin)
                print("Headless smoke test passed")
            finally:
                server.terminate()
                server.wait(timeout=8)
