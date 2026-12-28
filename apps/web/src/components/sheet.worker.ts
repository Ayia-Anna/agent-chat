import {read,utils} from '@e965/xlsx';
self.onmessage=async e=>{
  try{
    const {blob,ext,sheet}=e.data;
    const data=new Uint8Array(await blob.arrayBuffer());
    const csv=ext==='csv'||ext==='tsv';
    const book=read(data,{type:'array',sheetRows:2001,cellHTML:false,cellFormula:false,
      ...(csv?{raw:true,codepage:65001,FS:ext==='tsv'?'\t':','}:{})});
    const names=book.SheetNames;
    const ws=book.Sheets[names[sheet]];
    const range=utils.decode_range(ws['!fullref']||ws['!ref']||'A1');
    const more=range.e.r>=2000||range.e.c>=100;
    range.e.r=Math.min(range.e.r,1999);
    range.e.c=Math.min(range.e.c,99);
    const rows=utils.sheet_to_json<string[]>(ws,{header:1,defval:'',raw:false,range});
    self.postMessage({names,rows,more});
  }catch{self.postMessage(null)}
};
