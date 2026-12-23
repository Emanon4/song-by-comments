import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setTimeout as delay} from 'node:timers/promises';

const source = readFileSync(new URL('../rank.js',import.meta.url),'utf8');
function setup({cache=true, failSort=false, missingLayout=false}={}) {
  const element = ()=>({
    isConnected:true, offsetWidth:80, dataset:{}, addEventListener(){}, setAttribute(){},
    style:{setProperty(){},removeProperty(){}}, append(){}, remove(){this.isConnected=false;},
    insertBefore(e){e.parentNode=this; this.cell=e;}, querySelector(){return null;}
  });
  const root=element(), heading=element();
  const data=[{data:{id:'1'}},{data:{id:'2'}}];
  const index={id:'num',canSort:false,index:0};
  const api={rows:data,columns:[index],sortBy:{off:true},setSortBy(state){
    this.sortBy=state;
    this.rows=state.off||failSort?data:[...data].sort((a,b)=>index.sortFn(null,null,a,b));
  }};
  const rows=data.map(({data:{id}})=>{
    const row = element();
    row.dataset.log=JSON.stringify({params:{s_songId:id}});
    row.querySelector=sel=>sel.includes('ncr-count')?row.cell:element();
    if(!missingLayout)row.__reactFiberTest={
      memoizedProps:{columns:[index],cells:[{row:{api}}]},
      memoizedState:{memoizedState:[[index]]}
    };
    return row;
  });
  root.querySelectorAll=sel=>sel.includes('ncr-count')?[]:rows;
  const document={...element(),body:element(),head:element(),createElement:element,
    querySelectorAll:sel=>sel.includes('th-title')?[{parentElement:heading,closest:()=>({parentElement:root})}]:[]};
  const window=element(), active=new Set();
  const context={
    window,self:window,top:window,document,location:{protocol:'orpheus:',pathname:'/app.html'},
    queueMicrotask,URLSearchParams,AbortController,clearTimeout,
    setTimeout(fn,ms){const token=setTimeout(fn,ms);active.add(token);return token;},
    getComputedStyle:()=>({color:'black'}),MutationObserver:class {observe(){} disconnect(){}},
    localStorage:{getItem:()=>JSON.stringify(cache?[['1',12,Date.now()],['2',30,Date.now()]]:[]),setItem(){}},
    fetch:async()=>({ok:false,status:429})
  };
  runInNewContext(source, context);
  const ext=window.__seanNcmRank;
  return {api,rows,ext,close(){ext.dispose();for(const id of active)clearTimeout(id);}};
}
for(const [description,options,verify] of [
  ['offline with cache keeps usable ranking',{},({api,ext})=>{
    assert.equal(api.rows[0].data.id,'2');
    assert.equal(ext.health().order,'ok');
    assert.equal(ext.health().layout,'ok');
  }],
  ['offline without cache keeps native order and unknown counts',{cache:false},({api,rows})=>{
    assert.ok(api.sortBy.off);
    assert.equal(rows[0].cell.textContent,'—');
  }],
  ['ignored ordering rolls back to display only',{failSort:true},({api,ext})=>{
    assert.equal(ext.health().order,'disabled');
    assert.ok(api.sortBy.off);
  }],
  ['unsupported client layout stays native',{missingLayout:true},({api,rows,ext})=>{
    assert.ok(api.sortBy.off);
    assert.equal(rows[0].cell,undefined);
    assert.equal(ext.health().layout,'disabled');
  }]
]){
  test(description,async t=>{
    const env=setup(options);
    t.after(()=>env.close());
    assert.equal(await env.ext.startup('4.0.0',true),'offline');
    await delay(400);
    assert.equal(env.ext.health().changed,true);
    verify(env);
  });
}
