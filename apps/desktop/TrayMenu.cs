using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

sealed class TrayMenu : ContextMenuStrip {
    static readonly Color Panel=Color.FromArgb(33,31,30), Line=Color.FromArgb(67,64,59),
        Paper=Color.FromArgb(244,240,229), Accent=Color.FromArgb(255,121,70),
        Muted=Color.FromArgb(188,182,170), Online=Color.FromArgb(127,222,207);
    internal enum Symbol { Status, Open, Pause, Login, Download, Package, Exit }
    sealed class Frame : ToolStripRenderer {
        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e){e.Graphics.Clear(Panel);}
        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e){
            using(var p=new Pen(Line))e.Graphics.DrawRectangle(p,0,0,e.ToolStrip.Width-1,e.ToolStrip.Height-1);
        }
        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e){
            using(var p=new Pen(Line))e.Graphics.DrawLine(p,12,e.Item.Height/2,e.Item.Width-12,e.Item.Height/2);
        }
    }
    public TrayMenu(){
        Renderer=new Frame();
        ShowImageMargin=false;ShowCheckMargin=false;
        BackColor=Panel;ForeColor=Paper;
        Font=new Font("Microsoft YaHei UI",9.5f);
        Padding=new Padding(1,1,1,5);
        MinimumSize=new Size((int)Math.Round(234*DeviceDpi/96.0),0);
    }
    public ToolStripMenuItem AddRow(Symbol symbol,string text,EventHandler click=null){
        var item=new Row(symbol,text,DeviceDpi);
        if(click!=null)item.Click+=click;
        Items.Add(item);
        return item;
    }
    sealed class Row : ToolStripMenuItem {
        readonly Symbol symbol;
        float scale;
        public Row(Symbol symbol,string text,int dpi):base(text){
            this.symbol=symbol;
            scale=dpi/96f;
            AutoSize=false;
            Size=new Size(Px(232),Px(symbol==Symbol.Status?47:35));
            Margin=Padding.Empty;
        }
        int Px(int value){return (int)Math.Round(value*scale);}
        static void Fill(Graphics g,Color color,int x,int y,int w,int h){
            using(var b=new SolidBrush(color))g.FillRectangle(b,x,y,w,h);
        }
        protected override void OnPaint(PaintEventArgs e){
            var g=e.Graphics;
            scale=Owner.DeviceDpi/96f;
            var selected=Enabled&&Selected;
            bool header=symbol==Symbol.Status;
            var color=selected?(symbol==Symbol.Exit?Color.FromArgb(255,107,107):Accent):Paper;
            g.Clear(header?Color.FromArgb(24,24,23):Panel);
            if(selected){
                Fill(g,Color.FromArgb(57,39,31),0,0,Width,Height);
                Fill(g,color,0,0,Px(3),Height);
            }
            if(header){
                Fill(g,Accent,0,0,Px(3),Height);
                Fill(g,Line,0,Height-1,Width,1);
            }
            var state=g.Save();
            g.TranslateTransform(Px(15),Height/2-Px(8));
            g.ScaleTransform(scale,scale);
            g.SmoothingMode=SmoothingMode.AntiAlias;
            using(var pen=new Pen(selected?color:Muted,1.5f)){
                switch(symbol){
                    case Symbol.Status:
                        using(var brush=new SolidBrush(Text.StartsWith("投递")?Online:Accent))g.FillEllipse(brush,4,4,8,8);
                        break;
                    case Symbol.Open:
                        g.DrawRectangle(pen,1,2,14,12);g.DrawLine(pen,5,2,5,14);break;
                    case Symbol.Pause:
                        Fill(g,pen.Color,3,2,3,12);Fill(g,pen.Color,10,2,3,12);break;
                    case Symbol.Login:
                        g.DrawLine(pen,8,0,8,8);g.DrawArc(pen,1.5f,1.5f,13,13,-53,286);
                        Fill(g,Checked?Online:Line,(int)(Width/scale)-56,3,25,11);
                        Fill(g,Checked?Panel:Paper,(int)(Width/scale)-(Checked?40:54),5,7,7);
                        break;
                    case Symbol.Download:
                        g.DrawLine(pen,8,0,8,10);g.DrawLines(pen,new[]{new Point(3,6),new Point(8,11),new Point(13,6)});
                        g.DrawLine(pen,1,15,15,15);break;
                    case Symbol.Package:
                        g.DrawPolygon(pen,new[]{new Point(1,4),new Point(8,1),new Point(15,4),new Point(15,12),new Point(8,15),new Point(1,12)});
                        g.DrawLines(pen,new[]{new Point(1,4),new Point(8,7),new Point(15,4)});g.DrawLine(pen,8,7,8,15);break;
                    case Symbol.Exit:
                        g.DrawLines(pen,new[]{new Point(7,1),new Point(1,1),new Point(1,15),new Point(7,15)});
                        g.DrawLine(pen,5,8,15,8);g.DrawLines(pen,new[]{new Point(10,3),new Point(15,8),new Point(10,13)});break;
                }
            }
            g.Restore(state);
            TextRenderer.DrawText(g,Text,Font,new Rectangle(Px(42),0,Width-Px(symbol==Symbol.Login?52:49),Height),
                header?Muted:color,TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine|TextFormatFlags.EndEllipsis|TextFormatFlags.NoPadding);
        }
    }
}
