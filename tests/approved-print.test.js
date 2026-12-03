const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const root = path.resolve(__dirname,'../public');
const html = fs.readFileSync(path.join(root,'approved-print.html'),'utf8');
// Substitute only the browser ESM loader; exercise the real print-page logic.
const code = fs.readFileSync(path.join(root,'approved-print.js'),'utf8').replace("import('/vendor/pdfjs/pdf.min.mjs')",'Promise.resolve(window.testPdfjs)');
const revision='12345678-1234-1234-1234-123456789012';

async function printPage({status=200,pages=3,broken=false}={}) {
  const dom=new JSDOM(html,{url:`http://example.test/approved-print.html?study=7&revision=${revision}&auto=1`,runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window;
  const rendered=[]; let prints=0, destroyed=false;
  w.HTMLCanvasElement.prototype.getContext=()=>({});
  w.print=()=>{assert.equal(rendered.length,pages);prints++;};
  w.testPdfjs={GlobalWorkerOptions:{},getDocument:()=>({promise:Promise.resolve({numPages:pages,
    getPage:async number=>({getViewport:({scale})=>({width:595*scale,height:842*scale}),cleanup(){},render({canvasContext}){assert.equal(canvasContext.direction,'ltr');assert.equal(w.document.querySelectorAll('canvas')[number-1].dir,'ltr');return {promise:broken && number===2 ? Promise.reject(new Error('damaged PDF')) : Promise.resolve().then(()=>rendered.push(number))};}}),
    destroy:async()=>{destroyed=true;}
  })})};
  const requests=[];
  w.fetch=async url=>{
    requests.push(url);
    if (url==='/api/studies/7') return {ok:status===200,json:async()=>({status:'completed',approved_pdf_revision:revision,full_name:'Patient',patient_code:'1001',study_name:'CT',comprehensive_pdf_url:'/api/studies/7/comprehensive-pdf'})};
    return {ok:true,arrayBuffer:async()=>new Uint8Array([37,80,68,70]).buffer};
  };
  w.eval(code);
  for(let i=0;i<100;i++){if(prints || !w.document.getElementById('retryButton').hidden) break;await new Promise(resolve=>setTimeout(resolve,10));}
  return {dom,w,requests,rendered,get prints(){return prints;},get destroyed(){return destroyed;}};
}

test('approved print renders every page from the archived PDF before opening print dialog', async()=>{
  const result=await printPage();
  try {
    assert.equal(result.prints,1); assert.equal(result.destroyed,true);
    assert.equal(result.w.document.documentElement.dir,'rtl');
    assert.equal(result.w.document.querySelectorAll('canvas').length,3);
    assert.ok([...result.w.document.querySelectorAll('canvas')].every(canvas=>canvas.dir==='ltr'));
    assert.equal(result.w.document.getElementById('printButton').disabled,false);
    assert.equal(result.requests[1],`/api/studies/7/approved-pdf?v=${revision}`);
    assert.equal(result.w.document.getElementById('pdfLink').getAttribute('href'),'/api/studies/7/comprehensive-pdf');
    assert.match(result.w.document.getElementById('printStatus').textContent,/1001/);
  } finally {result.dom.window.close();}
});

test('missing access or a broken PDF never prints a partial medical file',async()=>{
  for(const options of [{status:401},{broken:true}]) {
    const result=await printPage(options);
    try {
      assert.equal(result.prints,0);
      assert.equal(result.w.document.getElementById('printButton').disabled,true);
      assert.equal(result.w.document.getElementById('retryButton').hidden,false);
    } finally {result.dom.window.close();}
  }
});
