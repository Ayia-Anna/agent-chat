using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Diagnostics;
using System.Threading;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;

partial class Setup {
    static string Db {get{return Path.Combine(Root,"data","agent-chat.sqlite");}}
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
        if(Directory.Exists(dest))throw new IOException("目标版本已存在");
        using(var archive=new ZipArchive(new MemoryStream(payload),ZipArchiveMode.Read)){
            var names=archive.Entries.Where(e=>e.Name.Length>0).Select(e=>e.FullName).ToArray();
            foreach(string name in names)SlotFile(dest,name);
            Directory.CreateDirectory(dest);
            AtomicWrite(Path.Combine(dest,Manifest),names);
            foreach(var entry in archive.Entries.Where(e=>e.Name.Length>0)){
                string file=SlotFile(dest,entry.FullName);
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                entry.ExtractToFile(file);
            }
        }
        foreach(string f in new[]{"VERSION","node.exe","AgentChat.exe","Maintenance.exe","packages/server/src/cli.mjs","apps/web/dist/index.html"})
            if(!File.Exists(Path.Combine(dest,f)))throw new Exception("缺少 "+f);
    }
    static void Backup(string bin,string snapshot,bool rollback){
        if(!File.Exists(Db))return;
        var start=new ProcessStartInfo(Path.Combine(bin,"node.exe"),"packages/server/src/cli.mjs backup \""+snapshot+"\""+(rollback?" --rollback":"")){
            WorkingDirectory=bin,CreateNoWindow=true,UseShellExecute=false
        };
        start.EnvironmentVariables["AGENT_CHAT_DB"]=Db;
        using(var p=Process.Start(start)){
            if(!p.WaitForExit(60000)||p.ExitCode!=0)throw new Exception(rollback?"仍有在途投递或备份校验失败，未回滚":"数据库备份校验失败，未切换版本");
        }
    }
    static void ValidateDatabase(string bin,string source){
        var check=new ProcessStartInfo(Path.Combine(bin,"node.exe"),"packages/server/src/cli.mjs check-migration"){
            WorkingDirectory=bin,CreateNoWindow=true,UseShellExecute=false
        };
        check.EnvironmentVariables["AGENT_CHAT_DB"]=File.Exists(source)?source:Path.Combine(bin,"migration-test.sqlite");
        using(var process=Process.Start(check))
            if(!process.WaitForExit(30000)||process.ExitCode!=0)throw new Exception("数据库迁移演练失败，保留原版本");
    }
    static string ReadVersion(string slot){return File.ReadAllText(Path.Combine(slot,"VERSION")).Trim();}
    static void Install(string current,string bin,byte[] data,bool rollback){
        bool switched=false;
        string snapshot=Db+"."+Guid.NewGuid()+".backup";
        string original=snapshot+".original";
        string[] previous=File.Exists(Previous)?File.ReadAllLines(Previous):null;
        try{
            Extract(data,bin);
            var version=new Version(ReadVersion(bin));
            string old=current!=null&&File.Exists(Path.Combine(current,"VERSION"))?ReadVersion(current):null;
            string source=snapshot;
            if(rollback){
                if(previous==null||previous.Length!=2||previous[0]!=version.ToString())
                    throw new InvalidDataException("请选择上一个版本的签名包");
                source=previous[1];
                if(!Same(Path.GetDirectoryName(source),Path.GetDirectoryName(Db))||
                   !Path.GetFileName(source).StartsWith("agent-chat.sqlite.")||!source.EndsWith(".backup")||
                   !File.Exists(source))throw new IOException("缺少升级前快照，已取消回滚");
                CheckPath(source);
            }else if(old!=null&&version<new Version(old))throw new IOException("请使用回滚功能降级。");
            Backup(rollback?current:bin,snapshot,rollback);
            ValidateDatabase(bin,source);
            try{
                if(rollback){
                    foreach(string suffix in new[]{"","-wal","-shm"})
                        if(File.Exists(Db+suffix))File.Move(Db+suffix,original+suffix);
                    File.Copy(source,Db);
                    switched=true;
                }
                if(rollback)File.Delete(Previous);
                else if(old!=null&&old!=version.ToString()&&File.Exists(snapshot))AtomicWrite(Previous,old,snapshot);
                Activate(bin);
            }catch{
                if(rollback){
                    if(switched)File.Delete(Db);
                    foreach(string suffix in new[]{"","-wal","-shm"})
                        if(File.Exists(original+suffix))File.Move(original+suffix,Db+suffix);
                }
                if(previous!=null)AtomicWrite(Previous,previous);else File.Delete(Previous);
                if(current!=null)Activate(current);else RemoveRegistration();
                throw;
            }
        }catch{
            if(Directory.Exists(bin))RemoveSlot(bin);
            EmptyOnly(Path.GetDirectoryName(bin));
            EmptyOnly(InstallBase(bin));
            throw;
        }
    }
    static void ClearCache(string path){
        if(!Directory.Exists(path))return;
        CheckPath(path);
        foreach(string d in Directory.GetDirectories(path))ClearCache(d);
        foreach(string f in Directory.GetFiles(path)){CheckPath(f);File.Delete(f);}
        EmptyOnly(path);
    }
    static void CleanLegacy(string home,string current){
        if(current==null)return;
        string source=Path.Combine(current,"Maintenance.exe");
        if(!File.Exists(source))return;
        foreach(string name in new[]{"Maintenance.exe","Maintenance-next.exe"}){
            string file=Path.Combine(home,name);
            if(!File.Exists(file)||Same(file,Application.ExecutablePath))continue;
            CheckPath(file);
            if(File.ReadAllBytes(file).SequenceEqual(File.ReadAllBytes(source)))File.Delete(file);
        }
    }
    static void Uninstall(string current,string home){
        if(current==null)return;
        ClearCache(Path.Combine(Root,"WebView"));
        string updates=Path.Combine(Root,"updates");
        CheckPath(updates);
        if(Directory.Exists(updates)){
            foreach(string file in Directory.GetFiles(updates,"*.acupdate")){
                Guid id;
                if(Guid.TryParseExact(Path.GetFileNameWithoutExtension(file),"N",out id))File.Delete(file);
            }
            EmptyOnly(updates);
        }
        File.Delete(Path.Combine(Root,"service.log"));
        CleanLegacy(home,current);
        Prune(home,null);
        RemoveRegistration();
        EmptyOnly(Root);
    }
    static bool Confirm(string text){return MessageBox.Show(text,"Agent Chat",MessageBoxButtons.YesNo)==DialogResult.Yes;}
    static string PackagePath(string[] args,bool quiet){
        if(args.Length>1)return args[1];
        if(quiet)throw new ArgumentException("缺少更新包");
        using(var picker=new OpenFileDialog{Filter="Agent Chat|*.acupdate"})
            return picker.ShowDialog()==DialogResult.OK?picker.FileName:null;
    }
    [STAThread] static int Main(string[] args){
        Application.EnableVisualStyles();
        bool quiet=args.Contains("--quiet");
        args=args.Where(a=>a!="--quiet").ToArray();
        string command=args.Length==0||args[0]=="--install-dir"?"install":args[0];
        bool automatic=command=="apply-release";
        bool tray=automatic&&args.Length==7&&args[6]=="--tray";
        bool verify=command=="verify"||command=="verify-release";
        quiet=quiet||automatic||verify;
        string staged=null,restart=null;
        bool installed=false;
        try{
            if(verify){
                if(command=="verify-release"){CheckRelease(File.ReadAllBytes(args[1]),args[2],args[3]);return 0;}
                if(args.Length==2){VerifiedPayload(File.ReadAllBytes(args[1]));return 0;}
                if(Directory.Exists(args[2]))return 2;
                Extract(File.ReadAllBytes(args[1]),Path.GetFullPath(args[2]));return 0;
            }
            if(automatic){
                var id=Guid.ParseExact(args[1],"N");
                staged=Path.Combine(Root,"updates",id.ToString("N")+".acupdate");
                WaitForShutdown(args[4]);WaitForShutdown(args[5]);
            }
            int option=Array.IndexOf(args,"--install-dir");
            string requested=null;
            if(option>=0){
                if(option+2!=args.Length||automatic)throw new ArgumentException("安装路径参数错误");
                requested=args[option+1];args=args.Take(option).ToArray();
            }
            if(command=="update"&&args.Length==3){
                WaitForShutdown(args[2]);
                Guid id;
                if(Same(Path.GetDirectoryName(args[1]),Path.Combine(Root,"updates"))&&
                   Same(Path.GetExtension(args[1]),".acupdate")&&Guid.TryParseExact(Path.GetFileNameWithoutExtension(args[1]),"N",out id))
                    staged=args[1];
            }
            bool first;
            using(var mutex=new Mutex(true,@"Local\AgentChat.Desktop",out first)){
                if(!first)throw new Exception("请先从托盘退出 Agent Chat");
                CheckPath(Root);
                string current=File.Exists(Active)?File.ReadAllText(Active).Trim():null;
                string home=current==null?null:InstallBase(current);
                if(current!=null)CheckPath(current);
                if(automatic){
                    if(!Same(current,Path.GetDirectoryName(Application.ExecutablePath)))throw new IOException("当前版本已改变");
                    restart=current;
                    if(new Version(args[2])<=new Version(ReadVersion(current)))throw new IOException("拒绝降级或重复安装");
                }
                if(command=="manage"){
                    if(quiet)throw new ArgumentException("请选择明确的维护操作");
                    command=ChooseAction();
                    if(command==null)return 0;
                }
                if(command=="uninstall"){
                    if(!quiet&&!Confirm("卸载 Agent Chat 程序、缓存和快捷方式？群聊、附件、备份和独立插件将保留。"))return 0;
                    Uninstall(current,home);
                    return 0;
                }
                string target=requested??home??Path.Combine(Path.GetDirectoryName(Root),"Programs","Agent Chat");
                if(command=="install"&&!quiet){
                    target=SelectFolder(target);
                    if(target==null)return 0;
                }
                target=Destination(target,home);
                byte[] data;
                if(automatic){
                    data=File.ReadAllBytes(staged);
                    CheckRelease(data,args[2],args[3]);
                }else if(command=="update"||command=="rollback"){
                    string file=PackagePath(args,quiet);
                    if(file==null)return 0;
                    if(!quiet&&!Confirm(command=="rollback"?"备份当前记录并恢复升级前的数据和程序？":"验证签名并更新到 "+target+"？"))return 0;
                    data=File.ReadAllBytes(file);
                }else if(command=="install"){
                    using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("package")){
                        if(stream==null)throw new ArgumentException("请使用安装包安装");
                        data=Read(stream);
                    }
                }else throw new ArgumentException("无效的维护操作");
                Directory.CreateDirectory(Root);
                CreateProgramDirectory(target);
                CreateProgramDirectory(Path.Combine(target,"versions"));
                string bin=Path.Combine(target,"versions",Guid.NewGuid().ToString());
                Install(current,bin,data,command=="rollback");
                installed=true;
                if(automatic)restart=bin;
                if(current!=null)CleanLegacy(home,current);
                Prune(target,bin,true);
                if(home!=null&&!Same(home,target))Prune(home,null,true);
            }
            if(!quiet)MessageBox.Show("已完成。请从开始菜单打开 Agent Chat。");return 0;
        }catch(Exception e){
            string error=(installed?"已安装，旧文件清理未完成。":"")+e.Message;
            if(!quiet)MessageBox.Show(error,"Agent Chat");
            else if(!verify)File.WriteAllText(Path.Combine(Path.GetTempPath(),"AgentChat-setup-error.txt"),error+"\n"+e);
            return installed?3:1;
        }finally{
            if(staged!=null)try{File.Delete(staged);EmptyOnly(Path.GetDirectoryName(staged));}catch(IOException){}
            if(restart!=null)Relaunch(restart,tray,!installed);
        }
    }
}
