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
const store = new RoomStore(openDatabase(':memory:'));
seedDemoWorkspace(store);
const adapters = new AdapterRegistry();
adapters.codex.discover=async()=>[];
const probe=adapters.probeAll.bind(adapters);
adapters.probeAll=async (db,demo)=>demo?probe(db,true):[];
const scheduler = new RoomScheduler(store, adapters);
for(let i=1;i<=115;i++) scheduler.sendMessage({roomId:'room_demo_mat',mode:'post_only',text:'page-test-'+i});
const app = createHttpServer(store, scheduler, adapters, new AgentChatMcpHandler(store, scheduler),
  {port: 0, staticDir: process.argv[1]});
console.log((await app.listen()).url);
"""

def verify(url):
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
                page.locator('.brand:visible').click()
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
            expect(page.locator(".rail-links button")).to_have_count(4)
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
        expect(desk.locator(".desk-task")).to_have_count(2)
        expect(desk.locator(".desk-note")).to_have_count(1)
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
        expect(desk.locator(".desk-task").first).not_to_be_visible()
        desk.locator(".rail-head").nth(1).click()
        desk.locator(".rail-head").last.click()
        expect(desk.locator(".desk-note")).to_be_visible()
        desk.locator(".desk-task").first.click()
        expect(page.locator(".modal-box")).to_contain_text("负责人")
        click("关闭")
        desk.locator(".room-requests summary").first.click()
        expect(desk.locator(".desk-choice").first).to_be_visible()
        desk.locator(".room-requests summary").first.click()
        page.locator(".person").filter(has_text="审查").locator("button").first.click()
        click("权限")
        panel=page.locator(".member-panel")
        native=panel.get_by_role("switch",name="原生生图与文件生成")
        expect(native).not_to_be_checked()
        native.check()
        click("保存")
        expect(panel).to_have_count(0)
        page.locator(".person").filter(has_text="审查").locator("button").first.click()
        click("权限")
        expect(native).to_be_checked()
        click("全部改为手动")
        expect(native).not_to_be_checked()
        click("保存")
        expect(desk.locator(".room-requests details")).to_have_count(2)
        desk.locator(".room-requests summary").first.click()
        page.once("dialog",lambda d:d.accept())
        with page.expect_response(lambda r:r.url.endswith("/resolve")) as accepted:
            desk.get_by_text("允许一次",exact=True).first.click()
        assert accepted.value.ok
        expect(desk.locator(".room-requests details")).to_have_count(1)
        expect(panel).to_have_count(0)
        click("增加额度")
        click("+6")
        qty=page.get_by_label("自定义次数")
        expect(qty).to_have_value("6")
        qty.fill("21")
        expect(page.get_by_text("确认增加",exact=True)).to_be_disabled()
        qty.fill("8")
        click("确认增加")
        expect(page.locator(".room-budget b")).to_have_text("12")
        quotes=page.locator(".quote-box")
        expect(quotes.first).to_be_visible()
        expect(quotes.first.locator(".quote-source")).to_have_text("#02 架构")
        expect(quotes.nth(1).locator(".quote-source")).to_have_text("#03 排障")
        assert quotes.evaluate_all("""items => items.every(item =>
            getComputedStyle(item).borderLeftColor === 'rgb(255, 121, 70)')""")
        expect(page.get_by_label("消息可见范围")).to_have_count(0)
        page.locator(".ops>button").click()
        expect(page.locator(".ops section")).to_contain_text("暂无待核对投递")
        page.locator(".ops>button").click()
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
        chat.evaluate("""el=>{
          el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
          el.innerHTML='<div>组词</div>';
          el.dispatchEvent(new InputEvent('input',{isComposing:true,data:'组词',bubbles:true}));
        }""")
        expect(chat.locator("div")).to_have_text("组词")
        chat.evaluate("""el=>el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'组词'}))""")
        expect(chat.locator("div")).to_have_count(0)
        expect(chat).to_have_text("组词")
        chat.fill("")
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
        chat.fill("隔离草稿")
        page.locator(".room-item").filter(has_text="材质工具开发").click()
        expect(desk.locator(".desk-task")).to_have_count(0)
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
        for i in [1,2]:
            chat.press("End")
            chat.press_sequentially("@")
            pop.locator("button").nth(i).click()
        with page.expect_response(lambda res: res.request.method == "POST" and res.url.endswith("/messages")) as event:
            chat.press("Control+Enter")
        assert len(event.value.json()["deliveries"]) == 2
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
        page.locator(".ops>button").click()
        expect(page.locator(".ops section")).to_contain_text("记录所选结论 · 2")
        page.locator(".ops textarea").fill("自动化测试纪要")
        with page.expect_response(lambda r:r.url.endswith("/conclusions")) as minutes:
            page.locator(".ops section button",has_text="记录所选结论").click()
        assert minutes.value.ok
        tab("审批中心")
        page.once("dialog", lambda d: d.accept())
        with page.expect_response(lambda r: r.url.endswith("/resolve")) as approval:
            click("拒绝")
        assert approval.value.ok
        tab("任务与结论")
        expect(page.get_by_text("隔离着色器预热的影响", exact=True).filter(visible=True)).to_be_visible()
        tab("设置")
        page.locator(".room-item:visible").filter(has_text="检查更新").click()
        updates=page.locator(".update-settings")
        current=json.loads((ROOT/'package.json').read_text())['version']
        expect(updates).to_contain_text("v"+current)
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
        updates.get_by_role("button",name="一键更新并重启").click()
        expect(updates.get_by_role("alert")).to_contain_text("校验失败")
        assert update_requests==[dict(action="check"),dict(action="install",version="8.10.0")]
        page.unroute("**/v1/updates", update_fixture)
        click("群聊上下文")
        page.get_by_label("最近消息条数").fill("8")
        click("保存上下文设置")
        expect(page.get_by_text("已保存，下次投递生效")).to_be_visible()
        click("数据与隐私")
        click("预览可清理目录")
        expect(page.get_by_text("可清理 0 项",exact=True)).to_be_visible()
        click("群聊上下文")
        expect(page.get_by_label("最近消息条数")).to_have_value("8")
        click("返回")
        expect(page.locator(".page-header h1:visible")).to_have_text("任务与结论")
        tab("设置")
        expect(page.get_by_text("Kimi Code (mock-", exact=False).first).to_be_visible()
        tab("成员库")
        page.locator(".row-item").filter(has_text="kimi-code").get_by_role("button").click()
        click("带着选择建新群")
        page.get_by_role("textbox",name="群名称").fill("回归测试群")
        click("创建讨论群")
        expect(page.locator(".room-item.active:visible")).to_contain_text("回归测试群")
        tab("群聊")
        page.get_by_title("新增项目").click()
        page.get_by_placeholder("项目名称").fill("空项目")
        click("创建项目")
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
        page.locator(".member-panel input[type=checkbox]:not([role=switch])").uncheck()
        click("保存")
        expect(page.locator(".person .seat-icon img")).to_be_visible()
        person.click()
        click("权限")
        expect(panel.locator("select")).to_have_value("reply")
        expect(panel.locator("input[type=checkbox]:not([role=switch])")).not_to_be_checked()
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
          {"name":"片.webm","mimeType":"video/webm","buffer":video}])
        drop_files(["示例.txt"])
        chat.press("Control+Enter")
        expect(page.locator(".media-item")).to_have_count(3)
        page.locator(".preview img").click()
        expect(page.locator("dialog[open]")).to_be_visible()
        page.keyboard.press("Escape")
        page.locator(".media-item").nth(1).scroll_into_view_if_needed()
        page.wait_for_function("document.querySelector('video')?.videoWidth===32")
        with page.expect_download() as download:
            page.locator(".media-item button",has_text="示例.txt").click()
        assert download.value.path().read_bytes()==b"test"
        page.reload()
        enter_demo()
        page.locator(".room-item").filter(has_text="附件测试").click()
        expect(page.locator(".media-item")).to_have_count(3)
        expect(page.locator(".seat-model").first).to_contain_text("high")
        expect(page.locator(".person .seat-icon img")).to_be_visible()
        svg=b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle r="10"/></svg>'
        page.locator(".pick input").set_input_files([
          {"name":"safe.svg","mimeType":"image/svg+xml","buffer":svg},
          {"name":"bad.svg","mimeType":"image/svg+xml","buffer":svg.replace(b'<circle',b'<circle onload="alert(1)"')}])
        chat.press("Control+Enter")
        expect(page.locator('.preview img[alt="safe.svg"]')).to_be_visible()
        expect(page.locator(".media-item").last).to_contain_text("无法预览")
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
        def rename(kind,name,new_name):
            manage(kind,name,"重命名")
            menu.locator("input").fill(new_name)
            choose("保存")
            expect(menu).to_have_count(0)
        page.get_by_title("新增项目").click()
        page.get_by_placeholder("项目名称").fill("管理测试")
        click("创建项目")
        rename("项目","管理测试","移动目标")
        manage("项目","移动目标","置顶")
        expect(page.locator(".project-row strong").first).to_have_text("移动目标")
        page.get_by_title("在移动目标新建群聊").click()
        page.get_by_role("textbox",name="群名称").fill("临时群")
        click("创建讨论群")
        expect(page.locator(".room-overview h1")).to_have_text("临时群")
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
        page.get_by_title("新增项目").click()
        page.get_by_placeholder("项目名称").fill("批量测试")
        click("创建项目")
        manage("项目","批量测试","删除项目")
        expect(remove_all).to_have_count(0)
        cancel.click()
        for group in ["临时甲","临时乙"]:
            page.get_by_title("在批量测试新建群聊").click()
            page.get_by_role("textbox",name="群名称").fill(group)
            click("创建讨论群")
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
        tab("任务与结论")
        expect(page.get_by_text("隔离着色器预热的影响", exact=True)).to_have_count(0)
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
        brand.locator("svg").click()
        before=brand.locator("span").bounding_box()
        page.keyboard.press("Tab")
        expect(page.locator("button:focus-visible")).to_have_css("outline-style","solid")
        page.keyboard.press("Shift+Tab")
        expect(brand).to_be_focused()
        expect(brand).to_have_css("outline-style","none")
        expect(brand.locator("span")).to_have_css("text-decoration-line","underline")
        assert brand.locator("span").bounding_box()==before
        enter_demo()
        brand.locator("svg").click()
        expect(brand.locator("span")).to_have_css("text-decoration-line","none")
        page.keyboard.press("ArrowDown")
        expect(brand).to_have_css("outline-style","none")
        expect(brand.locator("span")).to_have_css("text-decoration-line","underline")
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
        controls.get_by_label("最大化").click()
        expect(controls.get_by_label("还原")).to_be_visible()
        controls.get_by_label("最小化").click()
        controls.get_by_label("关闭并收至托盘").click()
        assert page.evaluate("commands.slice(-3)") == ["window:toggle","window:minimize","window:close"]
        assert not errors, errors
        browser.close()

if __name__ == "__main__":
    hidden = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with tempfile.TemporaryDirectory() as out:
        subprocess.run(["node", ROOT / "node_modules/vite/bin/vite.js", "build", "--outDir", out],
                       cwd=ROOT / "apps/web", check=True, creationflags=hidden)
        with subprocess.Popen(["node", "--input-type=module", "-e", SERVER, out],
                              cwd=ROOT, stdout=subprocess.PIPE, text=True, creationflags=hidden) as server:
            try:
                verify(server.stdout.readline().strip())
                print("Headless smoke test passed")
            finally:
                server.terminate()
                server.wait(timeout=8)
