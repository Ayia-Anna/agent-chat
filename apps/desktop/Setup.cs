using System;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Threading;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;

class Setup {
    static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"AgentChat");
    static readonly string Programs=Environment.GetFolderPath(Environment.SpecialFolder.Programs);
    static string Db {get{return Path.Combine(Root,"data","agent-chat.sqlite");}}
    static void Link(string name,string file,string args){
        dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        dynamic link=shell.CreateShortcut(Path.Combine(Programs,name+".lnk"));
        link.TargetPath=file;link.WorkingDirectory=Path.GetDirectoryName(file);link.Arguments=args;link.Save();
    }
    static void Activate(string folder){
        // The currently running maintenance binary may be locked. Keep the
        // launcher outside versions so uninstall can remove the whole bundle.
        string source=Path.Combine(folder,"Maintenance.exe");
        string maint=Path.Combine(Root,"Maintenance.exe");
        if(String.Equals(maint,Application.ExecutablePath,StringComparison.OrdinalIgnoreCase))
            maint=Path.Combine(Root,"Maintenance-next.exe");
        string stage=maint+"."+Guid.NewGuid()+".tmp";
        try{
            File.Copy(source,stage);
            if(File.Exists(maint))File.Replace(stage,maint,null);
            else File.Move(stage,maint);
        }finally{if(File.Exists(stage))File.Delete(stage);}
        Link("Agent Chat",Path.Combine(folder,"AgentChat.exe"),"");
        Link("Agent Chat 维护",maint,"manage");
        string auto=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),"Agent Chat.lnk");
        if(File.Exists(auto))File.Copy(Path.Combine(Programs,"Agent Chat.lnk"),auto,true);
        File.WriteAllText(Path.Combine(Root,"active"),folder);
    }
    static byte[] Read(Stream stream){
        using(var mem=new MemoryStream()){stream.CopyTo(mem);return mem.ToArray();}
    }
    static byte[] VerifiedPayload(byte[] data){
        if(data.Length<384)throw new Exception("更新包不完整");
        byte[] signature=new byte[384];
        Buffer.BlockCopy(data,0,signature,0,384);
        byte[] payload=new byte[data.Length-384];
        Buffer.BlockCopy(data,384,payload,0,payload.Length);
        using(var key=new RSACryptoServiceProvider(new CspParameters(24))){
            key.PersistKeyInCsp=false;
            key.FromXmlString(Keys.Public);
            if(!key.VerifyData(payload,"SHA256",signature))throw new Exception("更新包签名无效");
        }
        return payload;
    }
    static void CheckRelease(byte[] data,string version,string digest){
        using(var sha=SHA256.Create()){
            if(!String.Equals(BitConverter.ToString(sha.ComputeHash(data)).Replace("-",""),digest,StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("GitHub 文件摘要不一致");
        }
        using(var archive=new ZipArchive(new MemoryStream(VerifiedPayload(data)),ZipArchiveMode.Read)){
            var entry=archive.GetEntry("VERSION");
            if(entry==null||entry.Length>40)throw new InvalidDataException("缺少发行版本");
            using(var reader=new StreamReader(entry.Open())){
                if(reader.ReadToEnd().Trim()!=version)throw new InvalidDataException("更新包版本不匹配");
            }
        }
    }
    static void WaitForShutdown(string pid){
        try{
            using(var old=Process.GetProcessById(Int32.Parse(pid)))
                if(!old.WaitForExit(30000))throw new IOException("旧版尚未退出");
        }catch(ArgumentException){}
    }
    static void Relaunch(string folder,bool tray,bool failed){
        string args=(tray?"--tray ":"")+(failed?"--update-failed":"");
        Process.Start(new ProcessStartInfo(Path.Combine(folder,"AgentChat.exe"),args){WorkingDirectory=folder,UseShellExecute=false});
    }
    static void Extract(byte[] data,string dest){
        var payload=VerifiedPayload(data);
        using(var archive=new ZipArchive(new MemoryStream(payload),ZipArchiveMode.Read)){
            foreach(var entry in archive.Entries){
                string file=Path.GetFullPath(Path.Combine(dest,entry.FullName));
                if(!file.StartsWith(dest+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new Exception("更新路径无效");
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                if(entry.Name.Length>0)entry.ExtractToFile(file);
            }
        }
        foreach(string f in new[]{"node.exe","AgentChat.exe","Maintenance.exe","packages/server/src/cli.mjs","apps/web/dist/index.html"})
            if(!File.Exists(Path.Combine(dest,f)))throw new Exception("缺少 "+f);
    }
    static void Backup(string bin,string snapshot){
        if(!File.Exists(Db))return;
        var start=new ProcessStartInfo(Path.Combine(bin,"node.exe"),"packages/server/src/cli.mjs backup \""+snapshot+"\""){
            WorkingDirectory=bin,CreateNoWindow=true,UseShellExecute=false
        };
        start.EnvironmentVariables["AGENT_CHAT_DB"]=Db;
        using(var p=Process.Start(start)){
            if(!p.WaitForExit(60000)||p.ExitCode!=0)throw new Exception("存在在途投递或备份校验失败，未切换版本");
        }
    }
    static bool Confirm(string text){return MessageBox.Show(text,"Agent Chat",MessageBoxButtons.YesNo)==DialogResult.Yes;}
    [STAThread] static int Main(string[] args){
        bool automatic=(args.Length==6||args.Length==7)&&args[0]=="apply-release";
        bool tray=automatic&&args.Length==7&&args[6]=="--tray";
        string staged=null,restart=null;
        bool installed=false;
        bool quiet=automatic||(args.Length==1&&args[0]=="--quiet");
        bool verify=args.Length>0&&(args[0]=="verify"||args[0]=="verify-release");
        try{
            if(automatic){
                var id=Guid.ParseExact(args[1],"N");
                staged=Path.Combine(Root,"updates",id.ToString("N")+".acupdate");
                WaitForShutdown(args[4]);
                WaitForShutdown(args[5]);
            }
            if(verify){
                if(args[0]=="verify-release"){CheckRelease(File.ReadAllBytes(args[1]),args[2],args[3]);return 0;}
                if(args.Length==2){VerifiedPayload(File.ReadAllBytes(args[1]));return 0;}
                if(Directory.Exists(args[2]))return 2;
                Extract(File.ReadAllBytes(args[1]),Path.GetFullPath(args[2]));return 0;
            }
            if(args.Length==3&&args[0]=="update"){
                try{using(var old=Process.GetProcessById(int.Parse(args[2])))old.WaitForExit(20000);}catch(ArgumentException){}
            }
            bool first;
            using(var mutex=new Mutex(true,@"Local\AgentChat.Desktop",out first)){
                if(!first)throw new Exception("请先从托盘退出 Agent Chat");
                string active=Path.Combine(Root,"active"),prev=Path.Combine(Root,"previous");
                string current=File.Exists(active)?File.ReadAllText(active):null;
                if(automatic){
                    string own=Path.GetDirectoryName(Application.ExecutablePath);
                    if(!String.Equals(current,own,StringComparison.OrdinalIgnoreCase))throw new IOException("当前版本已改变");
                    restart=current;
                    if(new Version(args[2])<=new Version(File.ReadAllText(Path.Combine(current,"VERSION")).Trim()))
                        throw new IOException("拒绝降级或重复安装");
                }
                if(args.Length>0&&args[0]=="manage"){
                    var choice=MessageBox.Show("是 · 选择本地更新包\n否 · 回滚至上版及升级前数据库\n取消 · 更多选项","Agent Chat",MessageBoxButtons.YesNoCancel);
                    if(choice==DialogResult.Cancel){
                        if(!Confirm("卸载桌面程序？数据库、备份、插件及工作树将保留。"))return 0;
                        foreach(string f in new[]{Path.Combine(Programs,"Agent Chat.lnk"),Path.Combine(Programs,"Agent Chat 维护.lnk"),Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),"Agent Chat.lnk")})
                            if(File.Exists(f))File.Delete(f);
                        string versions=Path.Combine(Root,"versions");
                        if(Directory.Exists(versions)&&!File.GetAttributes(versions).HasFlag(FileAttributes.ReparsePoint))
                            foreach(string dir in Directory.GetDirectories(versions)){
                                Guid id;
                                if(Guid.TryParse(Path.GetFileName(dir),out id)&&File.Exists(Path.Combine(dir,"AgentChat.exe"))&&!File.GetAttributes(dir).HasFlag(FileAttributes.ReparsePoint))
                                    Directory.Delete(dir,true);
                            }
                        File.Delete(active);File.Delete(prev);return 0;
                    }
                    if(choice==DialogResult.No){
                        if(!File.Exists(prev))throw new Exception("无可回滚版本");
                        string[] old=File.ReadAllLines(prev);
                        if(!File.Exists(Path.Combine(old[0],"AgentChat.exe")))throw new Exception("旧程序不存在");
                        if(!Confirm("将备份当前数据后切回上一版，升级后的消息仅保存在备份中。继续？"))return 0;
                        string save=Db+"."+Guid.NewGuid()+".rollback";
                        Backup(current,save);
                        if(File.Exists(Db))File.Move(Db,save+".original");
                        foreach(string suffix in new[]{"-wal","-shm"})if(File.Exists(Db+suffix))File.Move(Db+suffix,save+".original"+suffix);
                        if(File.Exists(old[1]))File.Copy(old[1],Db);
                        Activate(old[0]);File.Delete(prev);return 0;
                    }
                    using(var file=new OpenFileDialog{Filter="Agent Chat|*.acupdate"}){
                        if(file.ShowDialog()!=DialogResult.OK)return 0;
                        args=new[]{"update",file.FileName};
                    }
                }
                if(!quiet&&!Confirm("按当前用户安装或更新 Agent Chat 到 "+Root+"？\n已有数据库会先备份。"))return 0;
                Directory.CreateDirectory(Root);
                string bin=Path.Combine(Root,"versions",Guid.NewGuid().ToString());
                byte[] data;
                if(automatic){
                    data=File.ReadAllBytes(staged);
                    CheckRelease(data,args[2],args[3]);
                }
                else if(args.Length>=2&&args[0]=="update")data=File.ReadAllBytes(args[1]);
                else using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("package"))data=Read(stream);
                Extract(data,bin);
                string snapshot=Db+"."+Guid.NewGuid()+".backup";
                Backup(bin,snapshot);
                string probe=Path.Combine(bin,"migration-test.sqlite");
                if(File.Exists(snapshot))File.Copy(snapshot,probe);
                var validation=new ProcessStartInfo(Path.Combine(bin,"node.exe"),"packages/server/src/cli.mjs check-migration"){
                    WorkingDirectory=bin,CreateNoWindow=true,UseShellExecute=false
                };
                validation.EnvironmentVariables["AGENT_CHAT_DB"]=probe;
                using(var process=Process.Start(validation)){
                    if(!process.WaitForExit(30000)||process.ExitCode!=0)throw new Exception("数据库升级演练失败，保留原版本");
                }
                File.Delete(probe);
                if(current!=null)File.WriteAllLines(prev,new[]{current,snapshot});
                Activate(bin);
                if(automatic){restart=bin;installed=true;}
            }
            if(!quiet)MessageBox.Show("已完成。请从开始菜单打开 Agent Chat。");return 0;
        }catch(Exception e){if(!verify&&!quiet)MessageBox.Show(e.Message,"Agent Chat");else if(quiet)File.WriteAllText(Path.Combine(Path.GetTempPath(),"AgentChat-setup-error.txt"),e.ToString());return 1;}
        finally{
            if(staged!=null)try{File.Delete(staged);}catch(IOException){}
            if(restart!=null)Relaunch(restart,tray,!installed);
        }
    }
}
