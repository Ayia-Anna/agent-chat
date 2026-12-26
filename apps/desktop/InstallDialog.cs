using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

partial class Setup {
    static Form Panel(string title){
        var form=new Form{
            Text="Agent Chat",Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath),
            BackColor=Color.FromArgb(33,31,30),ForeColor=Color.FromArgb(244,240,229),
            Font=new Font("Microsoft YaHei UI",9.5f),FormBorderStyle=FormBorderStyle.FixedDialog,
            StartPosition=FormStartPosition.CenterScreen,MinimizeBox=false,MaximizeBox=false
        };
        form.SuspendLayout();
        form.AutoScaleDimensions=new SizeF(96,96);
        form.AutoScaleMode=AutoScaleMode.Dpi;
        form.ClientSize=new Size(536,218);
        form.Controls.Add(new Label{Left=0,Top=0,Width=4,Height=52,BackColor=Color.Coral});
        form.Controls.Add(new Label{Left=22,Top=16,Width=485,Height=32,Text=title,Font=new Font(form.Font.FontFamily,14,FontStyle.Bold)});
        return form;
    }
    static Button ActionButton(Form form,string label,int x,int y,bool primary,DialogResult result){
        var b=new Button{Left=x,Top=y,Width=110,Height=34,Text=label,FlatStyle=FlatStyle.Flat,
            DialogResult=result,BackColor=primary?Color.FromArgb(255,121,70):Color.FromArgb(43,41,38),
            ForeColor=primary?Color.FromArgb(24,24,23):form.ForeColor};
        b.FlatAppearance.BorderSize=0;
        form.Controls.Add(b);
        return b;
    }
    static string SelectFolder(string current){
        using(var form=Panel("安装 Agent Chat")){
            form.Controls.Add(new Label{Left=24,Top=55,Width=470,Height=24,Text="程序位置    /    后续更新会沿用此目录"});
            var box=new TextBox{Left=24,Top=87,Width=366,Text=current,BorderStyle=BorderStyle.FixedSingle,
                BackColor=Color.FromArgb(24,24,23),ForeColor=form.ForeColor};
            form.Controls.Add(box);
            ActionButton(form,"浏览…",402,82,false,DialogResult.None).Click+=(s,e)=>{
                using(var picker=new FolderBrowserDialog{Description="选择安装位置，将自动创建 Agent Chat 子目录",SelectedPath=box.Text}){
                    if(picker.ShowDialog(form)==DialogResult.OK)
                        box.Text=Same(Path.GetFileName(picker.SelectedPath),"Agent Chat")?picker.SelectedPath:Path.Combine(picker.SelectedPath,"Agent Chat");
                }
            };
            form.Controls.Add(new Label{Left=24,Top=124,Width=490,Height=28,Text="聊天记录和设置保存在当前用户目录，安装前会自动备份数据库。",ForeColor=Color.FromArgb(188,182,170)});
            form.CancelButton=ActionButton(form,"取消",282,162,false,DialogResult.Cancel);
            form.AcceptButton=ActionButton(form,"安装",402,162,true,DialogResult.OK);
            form.ResumeLayout(true);
            return form.ShowDialog()==DialogResult.OK?box.Text:null;
        }
    }
    static string ChooseAction(){
        using(var form=Panel("维护 Agent Chat")){
            form.Controls.Add(new Label{Left=24,Top=62,Width=484,Height=80,Text="本地更新和回滚需要对应的签名更新包。\n回滚将恢复上版数据库，并备份当前记录。\n卸载会保留群聊、附件、备份及独立安装的插件。"});
            ActionButton(form,"卸载",24,162,false,DialogResult.Abort);
            ActionButton(form,"回滚上版",282,162,false,DialogResult.Retry);
            ActionButton(form,"本地更新",402,162,true,DialogResult.OK);
            form.ResumeLayout(true);
            switch(form.ShowDialog()){
                case DialogResult.OK:return "update";
                case DialogResult.Abort:return "uninstall";
                case DialogResult.Retry:return "rollback";
                default:return null;
            }
        }
    }
}
