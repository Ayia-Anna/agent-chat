using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Net;
using System.Linq;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;

using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;

[assembly:System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

class Desktop:Form {
    string Url="http://127.0.0.1:43120";
    static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"AgentChat");
    static readonly string Bin=AppDomain.CurrentDomain.BaseDirectory;
    static readonly string BuildVersion=File.ReadAllText(Path.Combine(Bin,"VERSION")).Trim();
    static EventWaitHandle focus;
    static System.IO.MemoryMappedFiles.MemoryMappedFile roomChannel;
    bool nativeLinks;
    static readonly JavaScriptSerializer json=new JavaScriptSerializer();
    readonly WebView2 browser=new WebView2();
    readonly NotifyIcon tray=new NotifyIcon();
    readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer();
    Process service;
    bool closing,checking,connected;
    bool trayStart=Environment.GetCommandLineArgs().Contains("--tray");
    protected override void SetVisibleCore(bool value){
        if(trayStart&&value){
            trayStart=false;
            if(!IsHandleCreated)CreateHandle();
            base.SetVisibleCore(false);
            return;
        }
        base.SetVisibleCore(value);
    }
    int failures,pending; DateTime retry;
    string token;
    string mentionTarget, pendingTarget;
    bool chatReady;
    readonly string updateKey=Guid.NewGuid().ToString("N");
    ToolStripMenuItem activity;
    [STAThread] static void Main(){
        string link=RoomLinks.Argument(Environment.GetCommandLineArgs());
        bool first;
        using(roomChannel=RoomLinks.Channel())
        using(var mutex=new Mutex(true,@"Local\AgentChat.Desktop",out first)){
            focus=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\AgentChat.Focus");
            if(!first){RoomLinks.Send(roomChannel,link);focus.Set();return;}
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var desktop=new Desktop();
            desktop.nativeLinks=RoomLinks.RegisterActive(Root,Application.ExecutablePath);
            desktop.OpenRoom(link);
            Application.Run(desktop);
        }
    }
    void Reveal(){Show();if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;Activate();}

    // Keep WS_THICKFRAME and the system menu for native sizing and snapping.
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd,IntPtr after,int x,int y,int w,int h,uint flags);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hwnd);
    // Win32 hit tests and the painted top inset are physical pixels. The
    // WebView tracks its own monitor scale, so leave document zoom alone.
    int Pixels(int dip){return (dip*DeviceDpi+48)/96;}
    bool customFrame, supportsFrame, pickingFolder;
    void SetFrame(bool enabled){
        if(customFrame==enabled)return;
        customFrame=enabled;
        SetWindowPos(Handle,IntPtr.Zero,0,0,0,0,0x37); // FRAMECHANGED, no move/size/z-order/activation
        UpdateFrame();
    }
    void UpdateFrame(){
        bool maximized=IsZoomed(Handle);
        int top=customFrame&&!maximized?Pixels(4):0;
        if(Padding.Top!=top)Padding=new Padding(0,top,0,0);
        if(customFrame && browser.CoreWebView2!=null)
            browser.CoreWebView2.PostWebMessageAsString(maximized?"window:maximized":"window:normal");
    }
    protected override void OnPaint(PaintEventArgs e){
        base.OnPaint(e);
        if(customFrame && Padding.Top>0){
            using(var brush=new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(237,117,70)))
                e.Graphics.FillRectangle(brush,0,0,Pixels(6),Padding.Top);
        }
    }
    protected override void WndProc(ref Message m){
        const int WM_NCCALCSIZE=0x83, WM_NCHITTEST=0x84, WM_SIZE=5, WM_DPICHANGED=0x02E0;
        if(customFrame && m.Msg==WM_NCCALCSIZE && m.LParam!=IntPtr.Zero){
            // Preserve native left/right/bottom borders. Keep the same inset at the top when maximized.
            int left=Marshal.ReadInt32(m.LParam), top=Marshal.ReadInt32(m.LParam,4);
            base.WndProc(ref m);
            int inset=IsZoomed(Handle)?Math.Max(0,Marshal.ReadInt32(m.LParam)-left):0;
            Marshal.WriteInt32(m.LParam,4,top+inset);
            m.Result=IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
        if(!customFrame||IsDisposed||!IsHandleCreated)return;
        if(m.Msg==WM_DPICHANGED || (m.Msg==WM_SIZE && m.WParam.ToInt32()!=1))UpdateFrame();
        if(m.Msg==WM_NCHITTEST && Padding.Top>0){
            long pos=m.LParam.ToInt64();
            var pt=PointToClient(new System.Drawing.Point((short)pos,(short)(pos>>16)));
            if(pt.Y>=0 && pt.Y<Padding.Top)
                m.Result=(IntPtr)(pt.X<Pixels(10)?13:pt.X>=ClientSize.Width-Pixels(10)?14:12);
        }
    }
    static bool IsWorkbench(string origin,string address){
        Uri page;
        var expected=new Uri(origin);
        return Uri.TryCreate(address,UriKind.Absolute,out page)
            && page.Scheme==expected.Scheme && page.Host==expected.Host && page.Port==expected.Port
            && page.UserInfo.Length==0 && page.AbsolutePath=="/";
    }
    void WindowCommand(object sender,CoreWebView2WebMessageReceivedEventArgs args){
        if(!IsWorkbench(Url,args.Source) || closing)return;
        string cmd;
        try{cmd=args.TryGetWebMessageAsString();}catch(ArgumentException){return;}
        if(cmd=="chat:ready"){
            chatReady=true;
            if(nativeLinks)browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {type="chat:links"}));
            SendPendingTarget();
            return;
        }
        if(cmd.StartsWith("attachment:",StringComparison.Ordinal)){
            Guid id;
            if(Guid.TryParseExact(cmd.Substring(11),"D",out id))
                BeginInvoke(new Action(()=>OpenAttachment(id.ToString("D"))));
            return;
        }
        if(cmd=="folders:probe"){
            browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {type="folders:available"}));
            return;
        }
        if(cmd=="folders:pick"){
            if(!pickingFolder){
                pickingFolder=true;
                // Return from the WebView2 callback before entering a modal message loop.
                BeginInvoke(new Action(PickProjectFolder));
            }
            return;
        }
        if(!supportsFrame)return;
        if(cmd=="window:ready"){SetFrame(true);UpdateFrame();return;}
        if(!customFrame)return;
        switch(cmd){
            case "window:minimize":WindowState=FormWindowState.Minimized;break;
            case "window:toggle":WindowState=IsZoomed(Handle)?FormWindowState.Normal:FormWindowState.Maximized;break;
            case "window:close":Close();break;
        }
    }
    void PickProjectFolder(){
        string[] paths=null;
        string error=null;
        try{
            if(closing||browser.Source==null||!IsWorkbench(Url,browser.Source.AbsoluteUri))return;
            // The Shell uses the owning Agent Chat window's icon in its title bar.
            paths=ProjectFolderPicker.Show(Handle);
        }catch(Exception){error="无法打开文件夹选择器，请输入绝对路径。";}
        finally{pickingFolder=false;}
        if(!closing&&!browser.IsDisposed&&browser.CoreWebView2!=null&&browser.Source!=null&&IsWorkbench(Url,browser.Source.AbsoluteUri))
            browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {type="folders:result",paths,error}));
    }
    void Notice(string text){
        mentionTarget=null;
        tray.ShowBalloonTip(4000,"Agent Chat",text,ToolTipIcon.Info);
    }
    void OpenRoom(string link){
        var target=RoomLinks.Target(link);
        if(target==null)return;
        pendingTarget=json.Serialize(target);
        SendPendingTarget();
    }
    void SendPendingTarget(){
        if(!chatReady||closing||pendingTarget==null||browser.CoreWebView2==null||
           browser.Source==null||!IsWorkbench(Url,browser.Source.AbsoluteUri))return;
        browser.CoreWebView2.PostWebMessageAsJson(pendingTarget);
        pendingTarget=null;
    }
    static string NoticeName(string name){
        var value=String.Join(" ",name.Split((char[])null,StringSplitOptions.RemoveEmptyEntries));
        return value.Length<=40?value:value.Substring(0,39)+"…";
    }
    void MessageAlert(dynamic alerts){
        if(alerts==null||closing)return;
        // Keep sound independent of the WebView and its background throttling.
        try{System.Media.SystemSounds.Asterisk.Play();}catch(Exception){}
        var item=alerts["latest"];
        if(item==null)return;
        int count=alerts["mentions"];
        string title=count>1?"Agent Chat · 有 "+count+" 条消息 @ 你":"Agent Chat · 有人 @ 你";
        string body=NoticeName((string)item["sender"])+" 在「"+NoticeName((string)item["room"])+"」中提到了你";
        if(item.ContainsKey("interactionKind")){
            string kind=item["interactionKind"];
            string action=kind=="approval"?"等待你授权":kind=="question"?"等待你回答":"需要在原应用处理";
            title=alerts["total"]>1?"Agent Chat · 有 "+alerts["total"]+" 项等待处理":"Agent Chat · "+action;
            body=NoticeName((string)item["sender"])+" 在「"+NoticeName((string)item["room"])+"」中"+action;
        }
        mentionTarget=json.Serialize(new{type="chat:mention",roomId=(string)item["roomId"],messageId=(string)item["messageId"]});
        tray.ShowBalloonTip(5000,title,body+"\n点击查看第 "+item["seq"]+" 条消息",ToolTipIcon.Info);
    }
    static Uri UpdateAddress(string input){
        Uri uri;
        if(!Uri.TryCreate(input,UriKind.Absolute,out uri)||uri.Scheme!="https"||
            uri.UserInfo.Length!=0||uri.Fragment.Length!=0||!uri.AbsolutePath.EndsWith(".acupdate",StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("请输入 HTTPS .acupdate 直链");
        return uri;
    }
    static void DownloadUpdate(Uri uri,string file){
        const int limit=128*1024*1024;
        // SystemDefault keeps OS TLS negotiation. Older explicit masks need TLS 1.2.
        if(ServicePointManager.SecurityProtocol!=SecurityProtocolType.SystemDefault)
            ServicePointManager.SecurityProtocol=SecurityProtocolType.Tls12;
        for(int hops=0; ;hops++){
            var request=(HttpWebRequest)WebRequest.Create(uri);
            request.AllowAutoRedirect=false;
            request.UseDefaultCredentials=false;
            request.Timeout=30000;
            request.ReadWriteTimeout=30000;
            using(var response=(HttpWebResponse)request.GetResponse()){
                int status=(int)response.StatusCode;
                if(status==301||status==302||status==303||status==307||status==308){
                    uri=UpdateRedirect(uri,response.Headers["Location"],hops);
                    continue;
                }
                if(response.StatusCode!=HttpStatusCode.OK||response.ContentLength>limit)
                    throw new IOException("更新地址无效或更新包超过 128 MiB");
                using(var stream=response.GetResponseStream())StageUpdate(stream,file,limit);
                return;
            }
        }
    }
    static Uri UpdateRedirect(Uri current,string location,int hops){
        Uri next;
        if(hops>=3||String.IsNullOrWhiteSpace(location)||!Uri.TryCreate(current,location,out next)
            ||next.Scheme!=Uri.UriSchemeHttps||next.UserInfo.Length!=0||next.Fragment.Length!=0)
            throw new IOException("更新跳转无效，仅允许最多三次 HTTPS 跳转");
        return next;
    }
    static void StageUpdate(Stream stream,string file,int limit){
        var clock=Stopwatch.StartNew();
        using(var output=new FileStream(file,FileMode.CreateNew,FileAccess.Write)){
            byte[] chunk=new byte[65536];int size;
            while((size=stream.Read(chunk,0,chunk.Length))>0){
                if(output.Length+size>limit||clock.Elapsed.TotalMinutes>3)throw new IOException("下载超限");
                output.Write(chunk,0,size);
            }
        }
        var check=new ProcessStartInfo(Path.Combine(Bin,"Maintenance.exe"),"verify \""+file+"\""){UseShellExecute=false,CreateNoWindow=true};
        using(var p=Process.Start(check)){
            if(!p.WaitForExit(20000)||p.ExitCode!=0)throw new InvalidDataException("更新包签名无效或验证超时");
        }
    }
    static void FetchRelease(string version,string sha,string file){
        Version target;
        if(!Version.TryParse(version,out target)||target.ToString(3)!=version||target<=new Version(BuildVersion)
            ||!System.Text.RegularExpressions.Regex.IsMatch(sha,@"\A[a-f0-9]{64}\z"))
            throw new InvalidDataException("更新版本或摘要无效");
        Uri address=UpdateAddress("https://github.com/Ayia-Anna/agent-chat/releases/download/v"+version+"/AgentChat.acupdate");
        DownloadUpdate(address,file);
        var check=new ProcessStartInfo(Path.Combine(Bin,"Maintenance.exe"),"verify-release \""+file+"\" "+version+" "+sha){
            UseShellExecute=false,CreateNoWindow=true
        };
        using(var p=Process.Start(check)){
            if(!p.WaitForExit(20000)||p.ExitCode!=0)throw new InvalidDataException("更新版本或校验值不匹配");
        }
    }
    async Task InstallRelease(string version,string sha){
        string id=Guid.NewGuid().ToString("N");
        string file=Path.Combine(Root,"updates",id+".acupdate");
        string failure=null;
        try{
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            await Task.Run(()=>FetchRelease(version,sha,file));
            if(closing||service==null||service.HasExited)return;
            var state=await Request("desktop-report","ready");
            if(closing||!(bool)state["allowed"])return;
            var args="apply-release "+id+" "+version+" "+sha+" "+Process.GetCurrentProcess().Id+" "+service.Id;
            if(!Visible)args+=" --tray";
            Process.Start(new ProcessStartInfo(Path.Combine(Bin,"Maintenance.exe"),args){UseShellExecute=false,CreateNoWindow=true});
            file=null;
            closing=true;Close();
        }catch(InvalidDataException){failure="invalid";}
        catch(Exception){failure="failed";}
        finally{
            if(file!=null)try{File.Delete(file);}catch(IOException){}
        }
        if(failure!=null&&!closing){
            try{await Request("desktop-report",failure);}catch(Exception){}
            Notice("更新失败，已保留当前版本。请在设置中查看详情。");
        }
    }
    async Task OnlineUpdate(ToolStripItem item){
        if(service==null){Notice("请先退出独立启动的房间服务");return;}
        string file=Path.Combine(Root,"updates",Guid.NewGuid().ToString("N")+".acupdate");
        item.Enabled=false;
        try{
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            using(var prompt=new Form{Text="从 HTTPS 地址更新",StartPosition=FormStartPosition.CenterScreen}){
                prompt.SuspendLayout();
                prompt.AutoScaleDimensions=new System.Drawing.SizeF(96,96);
                prompt.AutoScaleMode=AutoScaleMode.Dpi;
                prompt.ClientSize=new System.Drawing.Size(490,96);
                var box=new TextBox{Left=16,Top=12,Width=460,Text=Environment.GetEnvironmentVariable("AGENT_CHAT_UPDATE_URL")??""};
                var ok=new Button{Text="下载并验证",Left=350,Top=48,Width=126,DialogResult=DialogResult.OK};
                prompt.Controls.Add(box);prompt.Controls.Add(ok);prompt.AcceptButton=ok;
                prompt.ResumeLayout(true);
                if(prompt.ShowDialog()!=DialogResult.OK)return;
                var uri=UpdateAddress(box.Text.Trim());
                await Task.Run(()=>DownloadUpdate(uri,file));
            }
            if(closing)return;
            if(MessageBox.Show("更新包已通过签名验证。退出工作台并启动安装？","Agent Chat",MessageBoxButtons.YesNo)!=DialogResult.Yes)return;
            Process.Start(Path.Combine(Bin,"Maintenance.exe"),"update \""+file+"\" "+Process.GetCurrentProcess().Id);
            file=null;closing=true;Close();
        }catch(Exception ex){Notice("更新失败 · "+ex.Message);}
        finally{
            if(file!=null)try{File.Delete(file);}catch(IOException){}
            if(!closing)item.Enabled=true;
        }
    }
    Desktop(){
        SuspendLayout();
        AutoScaleDimensions=new System.Drawing.SizeF(96,96);
        AutoScaleMode=AutoScaleMode.Dpi;
        Text="Agent Chat";
        BackColor=System.Drawing.Color.FromArgb(24,24,23);
        Icon=System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        tray.Icon=Icon;tray.Text=Text;tray.Visible=true;
        if(Environment.GetCommandLineArgs().Contains("--update-failed"))Notice("安装更新未完成，已重新启动原版本。");
        var menu=new TrayMenu();
        tray.ContextMenuStrip=menu;
        activity=menu.AddRow(TrayMenu.Symbol.Status,"正在连接");
        activity.Enabled=false;
        tray.DoubleClick+=(s,e)=>Reveal();
        tray.BalloonTipClicked+=(s,e)=>{
            pendingTarget=mentionTarget;
            mentionTarget=null;
            Reveal();
            SendPendingTarget();
        };
        menu.AddRow(TrayMenu.Symbol.Open,"打开工作台",(s,e)=>Reveal());
        menu.AddRow(TrayMenu.Symbol.Pause,"全部暂停",async(s,e)=>{
            try{await Request("pause");Notice("已暂停全部群聊，执行中的调用可能仍在运行");}
            catch{Notice("暂停失败，请检查服务");}
        });
        var startup=menu.AddRow(TrayMenu.Symbol.Login,"登录时启动");
        startup.CheckOnClick=true;
        string auto=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),"Agent Chat.lnk");
        startup.Checked=File.Exists(auto);
        startup.Click+=(s,e)=>{
            try{
                if(startup.Checked){
                    var shortcut=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"Agent Chat.lnk");
                    if(!File.Exists(shortcut))throw new FileNotFoundException("缺少开始菜单快捷方式，请重新安装修复");
                    File.Copy(shortcut,auto,true);
                }else if(File.Exists(auto))File.Delete(auto);
            }catch(Exception ex){
                Notice("无法更改登录启动选项："+ex.Message);
            }finally{startup.Checked=File.Exists(auto);}
        };
        menu.Items.Add(new ToolStripSeparator());
        menu.AddRow(TrayMenu.Symbol.Download,"从网址更新…",async(s,e)=>await OnlineUpdate((ToolStripItem)s));
        menu.AddRow(TrayMenu.Symbol.Package,"安装本地更新…",(s,e)=>{
            using(var file=new OpenFileDialog{Filter="Agent Chat 更新|*.acupdate"}){
                if(file.ShowDialog()!=DialogResult.OK)return;
                if(service==null){Notice("请先退出独立启动的房间服务");return;}
                Process.Start(Path.Combine(Bin,"Maintenance.exe"),"update \""+file.FileName+"\" "+Process.GetCurrentProcess().Id);
                closing=true;Close();
            }
        });
        menu.Items.Add(new ToolStripSeparator());
        menu.AddRow(TrayMenu.Symbol.Exit,"退出",async(s,e)=>{if(await CanExit()){closing=true;Close();}});
        FormClosed+=(s,e)=>{tray.Dispose();menu.Dispose();timer.Dispose();};
        FormClosing+=(s,e)=>{
            if(!closing&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;Hide();Notice("已收至托盘，讨论将继续");return;}
            timer.Stop();tray.Visible=false;
            if(service!=null&&!service.HasExited){
                try{service.StandardInput.Close();service.WaitForExit(5000);}catch{}
            }
        };
        Controls.Add(browser);browser.Dock=DockStyle.Fill;browser.DefaultBackgroundColor=BackColor;
        ResumeLayout(true);
        // The design size describes the outer window, including its native borders.
        // WinForms auto-scaling alone only preserves the client rectangle.
        var area=Screen.FromControl(this).WorkingArea;
        MinimumSize=new System.Drawing.Size(Math.Min(area.Width,Pixels(880)),Math.Min(area.Height,Pixels(620)));
        Size=new System.Drawing.Size(Math.Min(area.Width,Pixels(1450)),Math.Min(area.Height,Pixels(940)));
        timer.Interval=1800;
        timer.Tick+=async(sender,args)=>{if(focus.WaitOne(0)){Reveal();OpenRoom(RoomLinks.Take(roomChannel));}await Check();};
        timer.Start();
        Shown+=async(s,e)=>{
            try{
                var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(Root,"WebView"));
                await browser.EnsureCoreWebView2Async(env);
                browser.CoreWebView2.Settings.AreHostObjectsAllowed=false;
                var core=browser.CoreWebView2;
                core.Settings.IsWebMessageEnabled=true;
                core.WebMessageReceived+=WindowCommand;
                try{
                    core.Settings.IsNonClientRegionSupportEnabled=true;
                    supportsFrame=true;
                    core.NavigationCompleted+=(sender,args)=>{if(!args.IsSuccess)SetFrame(false);};
                    core.ProcessFailed+=(sender,args)=>SetFrame(false);
                }catch(NotImplementedException){ /* Older runtimes keep their native title bar. */ }
                core.NavigationStarting+=(sender,args)=>{
                    args.Cancel=!IsWorkbench(Url,args.Uri);
                    if(!args.Cancel)chatReady=false;
                };
                browser.CoreWebView2.NewWindowRequested+=(sender,args)=>args.Handled=true;
                await Check();
            }catch(Exception ex){MessageBox.Show("请检查 WebView2 运行时。\n"+ex.Message);closing=true;Close();}
        };
    }
    async Task<bool> CanExit(){
        try{var result=await Request("status");
            if((int)result["active"]>0)return MessageBox.Show("还有成员尚未回复。退出后已提交的任务可能继续运行并消耗额度，重新打开后会自动检查结果。仍要退出吗？","Agent Chat",MessageBoxButtons.YesNo)==DialogResult.Yes;
        }catch{}
        return true;
    }
    async void OpenAttachment(string id){
        try {
            var result=await Request("attachment",id);
            string file=(string)result["path"];
            if(!File.Exists(file)||file.StartsWith(@"\\")||file.Contains("\"")||!Path.IsPathRooted(file))
                throw new IOException();
            // Active content and unknown formats are selected, never executed.
            string[] viewable={"pdf","doc","docx","xls","xlsx","ppt","pptx","odt","ods","odp","rtf","epub",
                "txt","md","csv","tsv","png","jpg","jpeg","gif","webp","bmp","heic","heif","tif","tiff","avif",
                "wav","mp3","flac","ogg","m4a","aac","mp4","avi","mkv","mov","webm","wmv","m4v","mpg","mpeg"};
            if(viewable.Contains(Path.GetExtension(file).TrimStart('.').ToLowerInvariant())){
                try {
                    Process.Start(new ProcessStartInfo(file){UseShellExecute=true,Verb="open"});
                    return;
                } catch(System.ComponentModel.Win32Exception){}
            }
            Process.Start(new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),"explorer.exe"),
                "/select,\""+file+"\""){UseShellExecute=false});
        } catch(Exception){Notice("无法打开附件，请检查原文件是否已移动或删除");}
    }
    async Task<dynamic> Request(string action,string outcome=null,bool alerts=false){
        using(var wc=new WebClient{Proxy=null}){
            if(token==null){
                var data=json.DeserializeObject(await wc.DownloadStringTaskAsync(Url+"/v1/bootstrap")) as System.Collections.Generic.Dictionary<string,object>;
                token=(string)data["token"];
            }
            wc.Headers["Authorization"]="Bearer "+token;
            wc.Encoding=System.Text.Encoding.UTF8;
            if(action=="desktop-poll"||action=="desktop-report"||action=="attachment")wc.Headers["X-AgentChat-Desktop"]=updateKey;
            wc.Headers["Content-Type"]="application/json";
            return json.DeserializeObject(await wc.UploadStringTaskAsync(Url+"/v1/desktop",json.Serialize(new{action=action,outcome=outcome,alerts=alerts})));
        }
    }
    async Task Check(){
        if(checking||closing)return;checking=true;
        bool ownsService=false;
        try{
            using(var wc=new WebClient{Proxy=null}){
                var health=json.DeserializeObject(await wc.DownloadStringTaskAsync(Url+"/v1/health")) as System.Collections.Generic.Dictionary<string,object>;
                ownsService=service!=null&&!service.HasExited&&service.Id==(int)health["pid"];
                if((string)health["version"]!=BuildVersion){
                    if(Url.EndsWith(":43120")){
                        Url="http://127.0.0.1:43122";
                        Notice("旧版服务占用默认端口，使用独立数据目录与端口 43122。插件需另行配置。");
                    }else activity.Text="端口已被其他版本占用";
                    return;
                }
            }
            var state=await Request(ownsService?"desktop-poll":"status",null,true);
            if(ownsService&&state["update"]!=null&&!closing){
                var update=state["update"];
                await InstallRelease((string)update["version"],(string)update["sha"]);
                return;
            }
            // The retry budget counts consecutive launch failures, not lifetime restarts.
            failures=0;retry=DateTime.MinValue;
            int count=state["approvals"];
            activity.Text="投递 "+state["active"]+" · 审批 "+count;
            if(count>pending)Notice("有 "+count+" 项审批等待处理");
            pending=count;
            // A compatible standalone service may predate desktop alerts.
            if(state.ContainsKey("alerts")){
                try{MessageAlert(state["alerts"]);}catch(Exception){ /* Shell notifications are optional. */ }
            }
            if(browser.CoreWebView2!=null&&!connected){
                connected=true;
                if(browser.Source==null||browser.Source.ToString()=="about:blank")browser.CoreWebView2.Navigate(Url+"/");
            }
        }catch{
            connected=false;token=null;activity.Text="服务离线";
            if(service!=null&&!service.HasExited)return;
            if(failures>=4){activity.Text="启动失败，请检查端口或日志";return;}
            if(DateTime.Now<retry)return;retry=DateTime.Now.AddSeconds(2<<failures);
            if(closing)return;
            failures++;
            var start=new ProcessStartInfo(Path.Combine(Bin,"node.exe"),"packages/server/src/cli.mjs server"){
                WorkingDirectory=Bin,UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardError=true
            };
            start.EnvironmentVariables["AGENT_CHAT_DESKTOP"]="1";
            start.EnvironmentVariables["AGENT_CHAT_DESKTOP_UPDATE_KEY"]=updateKey;
            start.EnvironmentVariables["AGENT_CHAT_PORT"]=new Uri(Url).Port.ToString();
            start.EnvironmentVariables["AGENT_CHAT_DB"]=Path.Combine(Root,"data","agent-chat.sqlite");
            try{
                service=Process.Start(start);
                service.ErrorDataReceived+=(s,e)=>{if(e.Data!=null)try{File.AppendAllText(Path.Combine(Root,"service.log"),DateTime.Now+" "+e.Data+"\n");}catch{}};
                service.BeginErrorReadLine();
            }catch{Notice("房间服务无法启动");}
        }finally{checking=false;}
    }
}

