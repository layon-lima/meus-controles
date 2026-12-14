"use strict";
/* NOVO módulo de Recebimentos — código próprio da Central.
 * Somente os contratos de negócio existentes são usados via JSON.
 * Não existe App legado, DOM substituído depois da carga nem iframe.
 */
(() => {
  const ROOT = "/central/modules/recebimentos";
  const $ = selector => document.querySelector(selector);
  const esc = value => String(value ?? "").replace(/[&<>"']/g,
    c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const normal = x => String(x ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g,"")
    .toLocaleLowerCase("pt-BR").trim();
  const money = x => (Number(x)||0).toLocaleString("pt-BR",{style:"currency",currency:"BRL"});
  const qty = x => Number(x||0).toLocaleString("pt-BR",{maximumFractionDigits:3});
  const dateBr = value => /^\d{4}-\d{2}-\d{2}/.test(value||"") ?
    String(value).slice(8,10)+"/"+String(value).slice(5,7)+"/"+String(value).slice(0,4) : (value||"—");
  const today = () => {
    const d=new Date(),p=n=>String(n).padStart(2,"0");
    return d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate());
  };
  const dec = raw => {
    const text=String(raw||"").trim().replace(/\s/g,"").replace(",",".");
    if (!/^\d+(?:\.\d{1,3})?$/.test(text) || Number(text)<=0)
      throw new Error("Informe uma quantidade positiva, com até 3 casas decimais e sem separador de milhar.");
    return text;
  };
  const store = {
    boards:[],controls:[],controlId:null,data:null,pending:[],tab:"pedidos",
    search:"",expanded:new Set(),searchCollapsed:new Set(),busy:false,revision:0,orderViews:new Map(),notesView:{sort:null,filters:new Map()},checkingNotes:false,checkedNotes:new Set()
  };
  let modal=null;
  async function api(path,method="GET",body,kind="json") {
    const resp=await fetch(ROOT+path,{
      method,credentials:"same-origin",cache:"no-store",
      headers:body===undefined?{Accept:"application/json"}:
        {"Content-Type":"application/json",Accept:kind==="blob"?"*/*":"application/json"},
      body:body===undefined?undefined:JSON.stringify(body)
    });
    if(kind==="blob"){
      if(!resp.ok)throw new Error("Não foi possível gerar o arquivo Excel.");
      return resp.blob();
    }
    const json=await resp.json().catch(()=>({error:"Resposta inválida do motor de recebimentos."}));
    if(!resp.ok)throw new Error(json.error||json.erro||"Falha ao executar operação de recebimento.");
    return json;
  }
  const cid=()=>store.controlId;
  const route=(part="")=>"/api/controls/"+cid()+"/receiving"+part;
  const items=()=>store.data?.items||[];
  const receipts=()=>store.data?.receipts||[];
  function toast(message,error=false) {
    if(window.NHFeedback){window.NHFeedback.notify(message,error);return;}
    const holder=$("#rx-notifications");
    const el=document.createElement("div");
    el.className="rx-toast"+(error?" error":"");
    el.textContent=message;
    holder.append(el);
    setTimeout(()=>el.remove(),4600);
  }
  function status(message,loading=false) {
    const el=$("#rx-status");
    el.textContent=message;
    el.classList.toggle("rx-loading",loading);
    el.hidden=!message;
  }
  function closeActionMenus(restoreFocus=false){
    document.querySelectorAll(".rx-action-toggle[aria-expanded='true']").forEach(button=>{
      button.setAttribute("aria-expanded","false");
      const panel=document.getElementById(button.dataset.rxMenu);
      if(panel)panel.hidden=true;
      if(restoreFocus&&!button.disabled)button.focus();
    });
  }
  function toggleActionMenu(button){
    const panel=document.getElementById(button.dataset.rxMenu);
    if(!panel||button.disabled||store.busy||!store.data)return;
    const opening=panel.hidden;
    closeActionMenus();
    if(opening){panel.hidden=false;button.setAttribute("aria-expanded","true")}
  }
  function setBusy(value) {
    store.busy=!!value;
    if(value){closeActionMenus();closeOrderPopup()}
    document.querySelectorAll("[data-action],[data-rx-menu],#rx-refresh,#rx-control").forEach(
      button=>button.disabled=!!value
    );
  }
  function dialog(title,subtitle,body,onSubmit,saveText="Salvar",variant="") {
    // A escolha inicial se transforma no formulário, sem sobrepor outra janela.
    const reuse=modal?.dataset.rxChooser==="1"?modal:null;
    if(!reuse)closeDialog();
    const host=$("#rx-dialog-layer");
    const markup='<div class="rx-dialog-mask" id="rx-mask"><section class="rx-dialog'+(variant==="summary"?" rx-dialog-summary":variant==="fiscal"?" rx-dialog-fiscal":variant==="chooser"?" rx-dialog-chooser":variant==="invoice"?" rx-dialog-invoice":"")+'" role="dialog" '+
      'aria-modal="true" aria-labelledby="rx-dialog-title">'+
      '<header class="rx-dialog-head"><div><h2 id="rx-dialog-title">'+esc(title)+'</h2>'+
      (subtitle?'<p>'+esc(subtitle)+'</p>':"")+'</div>'+
      '<button class="rx-close" type="button" data-close aria-label="Fechar">×</button></header>'+
      '<form id="rx-dialog-form" class="rx-form" autocomplete="off">'+
      (variant==="summary"?'<div class="rx-summary-toolbar"><input id="rx-summary-search" type="search" aria-label="Pesquisar no resumo" placeholder="Pesquisar fornecedor, pedido ou produto…" autocomplete="off"><button id="rx-summary-export" class="rx-button" type="button">↓ Exportar Excel</button></div>':"")+
      '<div class="rx-dialog-body">'+body+'</div>'+
      (variant==="chooser"&&!onSubmit?"":'<footer class="rx-dialog-foot"><button class="rx-button" type="button" data-close>'+(onSubmit?"Cancelar":"Fechar")+'</button>'+
      (onSubmit?'<button class="rx-button rx-button-primary" type="submit" id="rx-submit">'+esc(saveText)+'</button>':"")+'</footer>')+
      '</form></section></div>';
    if(reuse){
      const template=document.createElement("template");
      template.innerHTML=markup;
      reuse.rxCleanup?.();reuse.rxCleanup=null;
      delete reuse.dataset.rxChooser;
      reuse.replaceChildren(...template.content.firstElementChild.childNodes);
    }else host.innerHTML=markup;
    const mask=$("#rx-mask"),form=$("#rx-dialog-form");
    const close=()=>closeDialog();
    mask.onclick=e=>{if(e.target===mask||e.target.closest("[data-close]"))close()};
    form.addEventListener("submit",async e=>{
      e.preventDefault();
      if(!onSubmit||store.busy||!form.reportValidity())return;
      const button=$("#rx-submit");
      try{
        setBusy(true);if(button){button.disabled=true;button.textContent="Salvando…"}
        await onSubmit(new FormData(form),form);
        closeDialog();
      }catch(error){toast(error.message,true)}
      finally{setBusy(false);if(button&&button.isConnected){button.disabled=false;button.textContent=saveText}}
    });
    modal=mask;
    mask.querySelector("input,select,button")?.focus({preventScroll:true});
    return {mask,form,body:mask.querySelector(".rx-dialog-body")};
  }
  function closeDialog(){
    if(modal){modal.rxCleanup?.();modal.remove();modal=null}
    $("#rx-dialog-layer").replaceChildren();
  }
  function field(label,name,value="",attrs="",wide=false){
    return '<label class="rx-field'+(wide?" wide":"")+'"><span>'+esc(label)+'</span>'+
      '<input name="'+esc(name)+'" value="'+esc(value)+'" '+attrs+'></label>';
  }
  function select(label,name,options,value="",wide=false) {
    return '<label class="rx-field'+(wide?" wide":"")+'"><span>'+esc(label)+'</span>'+
      '<select name="'+esc(name)+'">'+options.map(([id,text])=>
        '<option value="'+esc(id)+'" '+(String(id)===String(value)?"selected":"")+'>'+esc(text)+'</option>'
      ).join("")+'</select></label>';
  }
  function normalizeFiscal(form) {
    const v=name=>String(form.get(name)||"").trim();
    return {
      date:v("date"),invoice_number:v("invoice_number"),access_key:v("access_key"),
      quantity:dec(v("quantity")),notes:v("notes"),
      serie:v("serie"),data_emissao:v("data_emissao"),
      fornecedor:v("fornecedor"),documento_fornecedor:v("documento_fornecedor"),
      valor_unitario:v("valor_unitario").replace(",","."),
      codigo_produto:v("codigo_produto"),cfop:v("cfop"),ncm:v("ncm"),
      lote:v("lote"),validade:v("validade"),origem_arquivo:"manual"
    };
  }
  function blank(title,desc){
    return '<div class="rx-blank"><strong>'+esc(title)+'</strong><span>'+esc(desc)+'</span></div>';
  }
  function loading(){
    status("Consultando pedidos e notas fiscais…",true);
    $("#rx-results").innerHTML=blank("Carregando recebimentos","Buscando dados no motor de recebimentos.");
  }
  function currentControl(){return store.controls.find(c=>Number(c.id)===Number(cid()))||null}
  function renderControlSelect(){
    const el=$("#rx-control");
    const receiving=store.controls.filter(c=>c.mode==="recebimento");
    el.innerHTML=receiving.length?
      receiving.map(c=>'<option value="'+Number(c.id)+'">'+esc(c.name)+'</option>').join(""):
      '<option value="">Nenhum controle cadastrado</option>';
    if(receiving.length)el.value=String(cid());
    el.disabled=!receiving.length;
  }
  function renderMetrics(){
    const t=store.data?.totals;
    const entries=[
      ["Produtos",t?.items,"products",'<path d="M3 7 12 2l9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5"/>'],
      ["Não recebidos",t?.pending,"pending",'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
      ["Parciais",t?.partial,"partial",'<circle cx="12" cy="12" r="9"/><path d="M12 3v9h9"/>'],
      ["Concluídos",t?.complete,"complete",'<path d="M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10zM8 12l3 3 5-6"/>'],
      ["Entregas",t?.receipts,"deliveries",'<path d="M3 5h12v12H3zM15 9h4l3 4v4h-7M7 17v1M18 17v1"/><circle cx="7" cy="19" r="2"/><circle cx="18" cy="19" r="2"/>']
    ];
    $("#rx-metrics").innerHTML=entries.map(([name,value,kind,icon])=>
      '<article class="rx-metric rx-metric-'+kind+'"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+icon+'</svg><span>'+name+'</span><strong>'+(value==null?"—":qty(value))+'</strong></article>').join("");
  }
  function supplierExpanded(key){
    return normal(store.search)?!store.searchCollapsed.has(key):store.expanded.has(key);
  }
  function toggleSupplier(key){
    const set=normal(store.search)?store.searchCollapsed:store.expanded;
    if(set.has(key))set.delete(key);else set.add(key);
  }
  const orderColumns=[
    {key:"order_number",label:"Pedido",cls:"rx-col-order"},
    {key:"product",label:"Produto",cls:"rx-col-product"},
    {key:"ordered_qty",label:"Qtd. pedida",cls:"rx-col-qty",numeric:true},
    {key:"received_qty",label:"Recebido",cls:"rx-col-qty",numeric:true},
    {key:"remaining_qty",label:"Falta",cls:"rx-col-qty",numeric:true},
    {key:"status",label:"Situação",cls:"rx-col-status"}
  ];
  const receiptColumns=[
    {key:"invoice_number",label:"NF-e",cls:"rx-note-invoice"},
    {key:"received_date",label:"Data",cls:"rx-note-date",value:r=>String(r.received_date||"").slice(0,10),format:v=>v?dateBr(v):"Em branco",date:true},
    {key:"supplier",label:"Fornecedor",cls:"rx-note-supplier",value:r=>String(r.supplier||"Emitente não identificado")},
    {key:"product",label:"Produto",cls:"rx-note-product"},
    {key:"order_number",label:"Pedido",cls:"rx-note-order"},
    {key:"received_qty",label:"Quantidade",cls:"rx-note-qty",numeric:true,value:r=>String(Number(r.received_qty||0))+" "+String(r.unit||""),format:v=>{const [n,...u]=String(v).split(" ");return (qty(Number(n))+" "+u.join(" ")).trim()},compare:(a,b)=>parseFloat(a)-parseFloat(b)||a.localeCompare(b,"pt-BR",{numeric:true})},
    {key:"gfarm_status",label:"GFARM",cls:"rx-note-gfarm",value:r=>String(r.gfarm_status||"NAO_ENVIADO").replaceAll("_"," ")}
  ];
  const orderStatus=p=>p.closed||p.status==="complete"?"Concluído":p.status==="partial"?"Parcial":"Não recebido";
  const supplierKey=p=>normal(p.supplier)||"sem fornecedor";
  const orderValue=(p,col)=>col.value?col.value(p):col.key==="status"?orderStatus(p):col.numeric?Number(p[col.key]||0):String(p[col.key]||"");
  const orderValueLabel=(v,col)=>col.format?col.format(v):col.numeric?qty(v):String(v||"Em branco");
  const orderValueKey=(p,col)=>String(orderValue(p,col));
  function orderView(key){
    if(!store.orderViews.has(key))store.orderViews.set(key,{sort:null,filters:new Map()});
    return store.orderViews.get(key);
  }
  function orderMatches(p,view,except,columns=orderColumns){
    return columns.every(col=>col.key===except||!view.filters.has(col.key)||view.filters.get(col.key).has(orderValueKey(p,col)));
  }
  function compareValues(a,b,col){
    return col.compare?col.compare(a,b):col.numeric?Number(a)-Number(b):String(a).localeCompare(String(b),"pt-BR",{numeric:true,sensitivity:"base"});
  }
  function orderCompare(a,b,col){return compareValues(orderValue(a,col),orderValue(b,col),col)}
  function orderFiltered(rows,view,columns=orderColumns){
    const result=rows.filter(p=>orderMatches(p,view,null,columns));
    const col=columns.find(c=>c.key===view.sort?.key);
    if(col)result.sort((a,b)=>orderCompare(a,b,col)*(view.sort.dir==="desc"?-1:1));
    return result;
  }
  function orderSource(){
    return items().filter(p=>normal([p.order_number,p.supplier,p.product].join(" ")).includes(normal(store.search)));
  }
  const filterIcon='<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7z"/></svg>';
  const sortIcon=dir=>'<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'+(dir==="asc"?'<path d="M12 20V4m-6 6 6-6 6 6"/>':'<path d="M12 4v16m-6-6 6 6 6-6"/>')+'</svg>';
  let orderPopup=null,orderAnchor=null;
  function closeOrderPopup(restoreFocus=false){
    if(!orderPopup)return;
    const anchor=orderAnchor;
    orderPopup.remove();orderPopup=null;orderAnchor=null;
    if(anchor?.isConnected&&anchor.matches("[data-order-filter]"))anchor.setAttribute("aria-expanded","false");
    if(restoreFocus&&anchor?.isConnected)anchor.focus({preventScroll:true});
  }
  function orderPopupPosition(x,y,w,h,vw,vh){
    const margin=8;
    return {left:Math.max(margin,Math.min(x,vw-w-margin)),top:Math.max(margin,Math.min(y,vh-h-margin))};
  }
  function positionOrderPopup(x,y){
    if(!orderPopup)return;
    const rowActions=orderPopup.classList.contains("rx-row-actions-popup");
    const pos=orderPopupPosition(x+(rowActions?5:0),y+(rowActions?5:0),orderPopup.offsetWidth,orderPopup.offsetHeight,window.innerWidth,window.innerHeight);
    orderPopup.style.left=pos.left+"px";orderPopup.style.top=pos.top+"px";
  }
  function makeOrderPopup(anchor,html,x,y,label){
    closeOrderPopup();closeActionMenus();
    const panel=document.createElement("div");
    panel.className="rx-order-popup"+(anchor.matches("[data-order-row],[data-receipt-row]")?" rx-row-actions-popup":"");
    panel.setAttribute("role","dialog");panel.setAttribute("aria-label",label);
    panel.innerHTML=html;document.body.append(panel);
    orderPopup=panel;orderAnchor=anchor;
    if(anchor.matches("[data-order-filter]"))anchor.setAttribute("aria-expanded","true");
    positionOrderPopup(x,y);
    return panel;
  }
  function openOrderActions(row,x,y){
    if(modal||store.busy||!store.data)return;
    const p=items().find(item=>String(item.id)===row.dataset.orderRow);
    if(!p)return;
    const canReceive=!p.closed&&Number(p.remaining_qty)>0;
    const id=esc(p.id);
    const panel=makeOrderPopup(row,
      '<header class="rx-order-popup-head"><strong>'+esc(p.product)+'</strong><small>'+esc(p.order_number||"Sem número")+' · '+esc(orderStatus(p))+'</small></header>'+
      '<div class="rx-order-popup-actions">'+
      (canReceive?'<button type="button" class="rx-button" data-action="receive" data-id="'+id+'"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>Receber produto</button>':'')+
      '<button type="button" class="rx-button" data-action="edit-item" data-id="'+id+'"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m14 5 5 5M4 20l4-1 12-12-4-4L4 15z"/></svg>Editar pedido / produto</button></div>',x,y,"Ações do produto");
    panel.querySelector("button")?.focus({preventScroll:true});
  }
  function openOrderFilter(button){
    if(modal||store.busy||!store.data)return;
    if(orderAnchor===button){closeOrderPopup(true);return}
    const notes=button.dataset.filterTable==="notes";
    const columns=notes?receiptColumns:orderColumns;
    const key=button.dataset.orderGroup,col=columns.find(c=>c.key===button.dataset.orderFilter);
    if(!col)return;
    const view=notes?store.notesView:orderView(key),source=notes?receiptSource():orderSource().filter(p=>supplierKey(p)===key);
    // Incluir valores do grupo inteiro para permitir recuperar opções excluídas.
    const distinct=new Map();
    source.forEach(p=>distinct.set(orderValueKey(p,col),orderValue(p,col)));
    // Preservar a seleção de valores temporariamente ocultos pela pesquisa global.
    const previous=view.filters.get(col.key);
    if(previous)previous.forEach(v=>{if(!distinct.has(v))distinct.set(v,col.numeric&&!col.value?Number(v):v)});
    const values=[...distinct].sort((a,b)=>compareValues(a[1],b[1],col));
    const chosen=new Set(previous?[...previous]:values.map(([v])=>v));
    const rect=button.getBoundingClientRect();
    const panel=makeOrderPopup(button,
      '<header class="rx-order-popup-head"><strong>'+esc(col.label)+'</strong></header>'+
      '<div class="rx-order-popup-actions">'+
      '<button type="button" class="rx-button" data-order-sort="asc">'+sortIcon("asc")+(col.date?"Mais antiga primeiro":col.numeric?"Menor para maior":"A → Z")+'</button>'+
      '<button type="button" class="rx-button" data-order-sort="desc">'+sortIcon("desc")+(col.date?"Mais recente primeiro":col.numeric?"Maior para menor":"Z → A")+'</button>'+
      '<button type="button" class="rx-button" data-order-sort="none">Remover classificação</button><button type="button" class="rx-button" data-column-reset>Restaurar colunas padrão</button></div>'+
      '<div class="rx-order-filter-values"><input type="search" class="rx-order-filter-search" placeholder="Pesquisar valores…" aria-label="Pesquisar valores do filtro">'+
      '<label class="rx-order-filter-choice"><input type="checkbox" data-order-all> <strong>Selecionar todos</strong></label>'+
      '<div class="rx-order-filter-list">'+values.map(([v,label],i)=>'<label class="rx-order-filter-choice" data-order-choice="'+i+'"><input type="checkbox" data-order-value="'+i+'"'+(chosen.has(v)?" checked":"")+'> <span>'+esc(orderValueLabel(label,col))+'</span></label>').join("")+'</div></div>'+
      '<footer class="rx-order-popup-foot"><button type="button" class="rx-button" data-order-clear>Limpar filtro</button><button type="button" class="rx-button rx-button-primary" data-order-apply>Aplicar</button></footer>',rect.left,rect.bottom+5,"Filtrar "+col.label);
    const all=panel.querySelector("[data-order-all]");
    const checkboxes=[...panel.querySelectorAll("[data-order-value]")];
    const visible=()=>checkboxes.filter(c=>!c.closest("label").hidden);
    const updateAll=()=>{const shown=visible(),n=shown.filter(c=>c.checked).length;all.checked=shown.length>0&&n===shown.length;all.indeterminate=n>0&&n<shown.length;all.disabled=!shown.length};
    panel.querySelector(".rx-order-filter-search").addEventListener("input",e=>{
      const q=normal(e.target.value);
      checkboxes.forEach((c,i)=>{c.closest("label").hidden=!normal(orderValueLabel(values[i][1],col)).includes(q)});
      updateAll();
    });
    all.addEventListener("change",()=>{visible().forEach(c=>c.checked=all.checked);updateAll()});
    checkboxes.forEach(c=>c.addEventListener("change",updateAll));
    updateAll();
    panel.querySelectorAll("[data-order-sort]").forEach(b=>b.addEventListener("click",()=>{
      view.sort=b.dataset.orderSort==="none"?null:{key:col.key,dir:b.dataset.orderSort};
      closeOrderPopup();render();
    }));
    panel.querySelector("[data-column-reset]").addEventListener("click",()=>{
      const kind=notes?"notes":"orders";saveColumnLayout(kind,{order:[],widths:{}});closeOrderPopup();render();
    });
    panel.querySelector("[data-order-clear]").addEventListener("click",()=>{view.filters.delete(col.key);closeOrderPopup();render()});
    panel.querySelector("[data-order-apply]").addEventListener("click",()=>{
      const selected=new Set(checkboxes.filter(c=>c.checked).map(c=>values[Number(c.dataset.orderValue)][0]));
      if(selected.size===values.length)view.filters.delete(col.key);else view.filters.set(col.key,selected);
      closeOrderPopup();render();
    });
    panel.querySelector(".rx-order-filter-search").focus({preventScroll:true});
  }
  // Layout local, independente do estado fiscal e das marcações de conferência.
  const columnLayoutKey="central.recebimentos.columns.v1";
  const columnLayouts=(()=>{
    try{const value=JSON.parse(localStorage.getItem(columnLayoutKey)||"{}");return value&&typeof value==="object"&&!Array.isArray(value)?value:{}}
    catch{return {}}
  })();
  const layoutColumns=kind=>kind==="notes"?receiptColumns:orderColumns;
  function columnLimits(key){
    return {min:({invoice_number:120,received_date:100,supplier:120,product:120,order_number:100,gfarm_status:100,status:100,received_qty:105,ordered_qty:105,remaining_qty:85})[key]||90,max:1000};
  }
  function boundedColumnWidth(key,width){
    const {min,max}=columnLimits(key);
    return Math.max(min,Math.min(max,Math.round(Number(width)||min)));
  }
  function normalizeColumnLayout(kind,raw){
    const defaults=layoutColumns(kind).map(c=>c.key),allowed=new Set(defaults);
    const order=[...new Set((Array.isArray(raw?.order)?raw.order:[]).filter(k=>allowed.has(k)))];
    defaults.forEach(k=>{if(!order.includes(k))order.push(k)});
    const widths={};
    if(raw?.widths&&typeof raw.widths==="object"){
      for(const k of defaults)if(Number.isFinite(raw.widths[k])&&raw.widths[k]>0)widths[k]=boundedColumnWidth(k,raw.widths[k]);
    }
    return {order,widths};
  }
  function getColumnLayout(kind){return normalizeColumnLayout(kind,columnLayouts[kind])}
  function saveColumnLayout(kind,layout){
    columnLayouts[kind]=normalizeColumnLayout(kind,layout);
    try{localStorage.setItem(columnLayoutKey,JSON.stringify(columnLayouts))}catch{}
  }
  function moveColumn(order,source,target,after){
    if(source===target||!order.includes(source)||!order.includes(target))return order.slice();
    const next=order.filter(k=>k!==source),at=next.indexOf(target);
    next.splice(at+(after?1:0),0,source);return next;
  }
  const tableSelector=kind=>kind==="notes"?".rx-notes-table .rx-table":".rx-orders-table .rx-table";
  const tableKind=table=>table.closest(".rx-notes-table")?"notes":"orders";
  const tableHeaders=table=>Array.from(table.tHead?.rows[0]?.cells||[]);
  function applyColumnWidths(table,layout){
    const keys=layout.order,headers=tableHeaders(table),cols=Array.from(table.querySelectorAll("colgroup > col"));
    const complete=keys.every(k=>Number.isFinite(layout.widths[k]));
    if(!complete){table.style.removeProperty("width");table.style.removeProperty("min-width");cols.forEach(c=>c.style.removeProperty("width"));return}
    let total=0;
    headers.forEach((th,i)=>{
      const key=th.dataset.rxColumn,width=key?boundedColumnWidth(key,layout.widths[key]):40;
      if(cols[i])cols[i].style.width=width+"px";
      total+=width;
      const grip=th.querySelector(".rx-column-resize");
      if(grip)grip.setAttribute("aria-valuenow",String(width));
    });
    // Largura exata: crescer uma coluna desloca as seguintes, sem esmagá-las.
    table.style.width=total+"px";table.style.minWidth=total+"px";
  }
  function decorateColumnTable(table,kind){
    const layout=getColumnLayout(kind),headers=tableHeaders(table),defs=layoutColumns(kind);
    const offset=headers.length-defs.length;
    if(offset!==0&&offset!==1)return;
    const original=headers.slice(offset).map(th=>th.querySelector("[data-order-filter]")?.dataset.orderFilter);
    if(original.length!==defs.length||new Set(original).size!==defs.length||!defs.every(c=>original.includes(c.key)))return;
    const indices=layout.order.map(k=>original.indexOf(k)+offset);
    const reorder=parent=>{
      const children=Array.from(parent.children);
      if(children.length!==headers.length)return;
      indices.forEach(i=>parent.append(children[i]));
    };
    const colgroup=table.querySelector("colgroup");if(colgroup)reorder(colgroup);
    reorder(table.tHead.rows[0]);
    for(const body of table.tBodies)for(const row of body.rows)reorder(row);
    table.classList.add("rx-custom-columns");
    tableHeaders(table).forEach(th=>{
      const filter=th.querySelector("[data-order-filter]");if(!filter)return;
      const key=filter.dataset.orderFilter,label=defs.find(c=>c.key===key).label;
      th.dataset.rxColumn=key;
      const handle=document.createElement("button");handle.type="button";handle.className="rx-column-grab";
      handle.setAttribute("aria-label","Mover coluna "+label+"; use Alt e setas");handle.title="Arraste para mover a coluna";
      handle.innerHTML='<svg width="10" height="13" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true"><circle cx="4" cy="4" r="1"/><circle cx="8" cy="4" r="1"/><circle cx="4" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="8" cy="12" r="1"/></svg>';
      const grip=document.createElement("span");grip.className="rx-column-resize";grip.tabIndex=0;
      grip.setAttribute("role","separator");grip.setAttribute("aria-orientation","vertical");grip.setAttribute("aria-label","Largura da coluna "+label);grip.title="Arraste a borda para redimensionar; setas para ajustar";
      const limits=columnLimits(key);grip.setAttribute("aria-valuemin",String(limits.min));grip.setAttribute("aria-valuemax",String(limits.max));
      th.prepend(handle);th.append(grip);
    });
    applyColumnWidths(table,layout);
    tableHeaders(table).forEach(th=>th.querySelector(".rx-column-resize")?.setAttribute("aria-valuenow",String(Math.round(th.getBoundingClientRect().width))));
  }
  function decorateReceiptTables(){
    document.querySelectorAll("#rx-results .rx-notes-table .rx-table,#rx-results .rx-orders-table .rx-table").forEach(table=>decorateColumnTable(table,tableKind(table)));
  }
  function snapshotWidths(table){
    const widths={};tableHeaders(table).forEach(th=>{const key=th.dataset.rxColumn;if(key)widths[key]=boundedColumnWidth(key,th.getBoundingClientRect().width)});return widths;
  }
  let columnGesture=null;
  function clearColumnGesture(restore=false){
    const g=columnGesture;if(!g)return;
    columnGesture=null;
    g.table.classList.remove("rx-column-dragging");
    document.body.classList.remove("rx-columns-moving","rx-columns-resizing");
    g.table.querySelectorAll(".rx-column-before,.rx-column-after").forEach(th=>th.classList.remove("rx-column-before","rx-column-after"));
    if(g.handle.hasPointerCapture?.(g.pointerId))try{g.handle.releasePointerCapture(g.pointerId)}catch{}
    if(restore&&g.mode==="resize"&&g.table.isConnected)applyColumnWidths(g.table,g.original);
  }
  document.addEventListener("pointerdown",e=>{
    const handle=e.target.closest(".rx-column-grab,.rx-column-resize");
    if(!handle||e.button!==0||modal||store.busy||columnGesture)return;
    const th=handle.closest("th[data-rx-column]"),table=th?.closest("table");if(!table)return;
    const kind=tableKind(table),key=th.dataset.rxColumn,original=getColumnLayout(kind);
    e.preventDefault();e.stopPropagation();closeOrderPopup();
    const mode=handle.matches(".rx-column-resize")?"resize":"move";
    columnGesture={handle,table,kind,key,mode,pointerId:e.pointerId,start:e.clientX,original,active:false,target:null,after:false,widths:snapshotWidths(table),actualWidth:th.getBoundingClientRect().width};
    try{handle.setPointerCapture(e.pointerId)}catch{}
  });
  document.addEventListener("pointermove",e=>{
    const g=columnGesture;if(!g||g.pointerId!==e.pointerId)return;
    if(!g.table.isConnected){clearColumnGesture();return}
    const delta=e.clientX-g.start;
    if(!g.active&&Math.abs(delta)<4)return;
    g.active=true;e.preventDefault();
    if(g.mode==="resize"){
      document.body.classList.add("rx-columns-resizing");
      g.widths[g.key]=boundedColumnWidth(g.key,g.actualWidth+delta);
      applyColumnWidths(g.table,{order:g.original.order,widths:g.widths});
    }else{
      document.body.classList.add("rx-columns-moving");g.table.classList.add("rx-column-dragging");
      const hit=document.elementFromPoint(e.clientX,e.clientY)?.closest("th[data-rx-column]");
      g.table.querySelectorAll(".rx-column-before,.rx-column-after").forEach(th=>th.classList.remove("rx-column-before","rx-column-after"));
      g.target=null;
      if(hit?.closest("table")===g.table&&hit.dataset.rxColumn!==g.key){
        const rect=hit.getBoundingClientRect();g.target=hit.dataset.rxColumn;g.after=e.clientX>rect.left+rect.width/2;
        hit.classList.add(g.after?"rx-column-after":"rx-column-before");
      }
    }
  },{passive:false});
  document.addEventListener("pointerup",e=>{
    const g=columnGesture;if(!g||g.pointerId!==e.pointerId)return;
    const valid=g.active&&g.table.isConnected;
    if(valid&&g.mode==="resize")saveColumnLayout(g.kind,{order:g.original.order,widths:g.widths});
    else if(valid&&g.target)saveColumnLayout(g.kind,{order:moveColumn(g.original.order,g.key,g.target,g.after),widths:g.original.widths});
    clearColumnGesture();
    if(valid&&g.mode==="resize"){
      const layout=getColumnLayout(g.kind);
      document.querySelectorAll(tableSelector(g.kind)).forEach(table=>applyColumnWidths(table,layout));
    }else if(valid&&g.target){render();}
  });
  document.addEventListener("pointercancel",e=>{if(columnGesture?.pointerId===e.pointerId)clearColumnGesture(true)});
  document.addEventListener("lostpointercapture",e=>{if(columnGesture?.pointerId===e.pointerId)clearColumnGesture(true)});
  window.addEventListener("blur",()=>clearColumnGesture(true));
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape"&&columnGesture){clearColumnGesture(true);e.preventDefault();return}
    const grip=e.target.closest?.(".rx-column-grab,.rx-column-resize");
    if(!grip||modal||store.busy||!["ArrowLeft","ArrowRight"].includes(e.key))return;
    if(grip.matches(".rx-column-grab")&&!e.altKey)return;
    const th=grip.closest("th[data-rx-column]"),table=th.closest("table"),kind=tableKind(table),key=th.dataset.rxColumn,layout=getColumnLayout(kind),dir=e.key==="ArrowLeft"?-1:1;
    e.preventDefault();e.stopPropagation();
    if(grip.matches(".rx-column-resize")){
      const widths=snapshotWidths(table);widths[key]=boundedColumnWidth(key,widths[key]+dir*(e.shiftKey?30:10));
      saveColumnLayout(kind,{order:layout.order,widths});
      document.querySelectorAll(tableSelector(kind)).forEach(t=>applyColumnWidths(t,getColumnLayout(kind)));
    }else{
      const target=layout.order[layout.order.indexOf(key)+dir];if(!target)return;
      saveColumnLayout(kind,{order:moveColumn(layout.order,key,target,dir>0),widths:layout.widths});
      render();
      Array.from(document.querySelectorAll(tableSelector(kind)+" th[data-rx-column]")).find(t=>t.dataset.rxColumn===key)?.querySelector(".rx-column-grab")?.focus({preventScroll:true});
    }
  });
  function renderOrders(){
    const rows=orderSource();
    if(!rows.length)return blank("Nenhum produto encontrado","Cadastre ou importe pedidos para começar.");
    const groups=new Map();
    for(const row of rows){
      const key=supplierKey(row);
      if(!groups.has(key))groups.set(key,{name:row.supplier||"Fornecedor não informado",rows:[]});
      groups.get(key).rows.push(row);
    }
    return [...groups.entries()].sort((a,b)=>a[1].name.localeCompare(b[1].name,"pt-BR"))
      .map(([key,group])=>{
        const expanded=supplierExpanded(key),view=orderView(key),shown=orderFiltered(group.rows,view);
        const columns='<colgroup>'+orderColumns.map(col=>'<col class="'+col.cls+'">').join("")+'</colgroup>'+
          '<thead><tr>'+orderColumns.map(col=>{
            const sort=view.sort?.key===col.key?view.sort.dir:null,filtered=view.filters.has(col.key);
            return '<th scope="col"'+(sort?' aria-sort="'+(sort==="asc"?"ascending":"descending")+'"':"")+' class="'+(col.numeric?"rx-number":"")+'">'+
              '<button type="button" class="rx-order-filter'+(filtered||sort?' is-active':'')+'" data-order-filter="'+col.key+'" data-order-group="'+esc(key)+'" aria-expanded="false" aria-label="Filtrar e classificar '+esc(col.label)+'"><span>'+esc(col.label)+'</span>'+(sort?sortIcon(sort):"")+filterIcon+'</button></th>';
          }).join("")+'</tr></thead>';
        const count=shown.length===group.rows.length?group.rows.length+" produto(s)":shown.length+" de "+group.rows.length+" produto(s)";
        return '<article class="rx-group rx-supplier-card '+(expanded?"is-open":"")+'">'+
          '<button type="button" class="rx-group-head" data-group="'+esc(key)+'" aria-expanded="'+expanded+'">'+
          '<span class="rx-supplier-label"><strong>'+esc(group.name)+'</strong><small>'+count+'</small></span>'+
          '<span class="rx-group-icon" aria-hidden="true">›</span></button>'+
          (expanded?'<div class="rx-group-table rx-orders-table"><table class="rx-table">'+columns+
            '<tbody>'+(shown.length?shown.map(p=>'<tr class="rx-order-line" data-order-row="'+esc(p.id)+'" tabindex="0" aria-label="'+esc(p.product+' · '+p.order_number+' · duplo clique ou Enter para ações')+'">'+
            '<td><strong>'+esc(p.order_number)+'</strong></td>'+
            '<td><strong>'+esc(p.product)+'</strong><small>'+esc(p.unit)+'</small></td>'+
            '<td class="rx-number">'+qty(p.ordered_qty)+'</td>'+
            '<td class="rx-number">'+qty(p.received_qty)+'</td>'+
            '<td class="rx-number">'+qty(p.remaining_qty)+'</td>'+
            '<td><span class="rx-pill '+esc(p.status)+'">'+esc(orderStatus(p))+'</span></td></tr>').join(""):
            '<tr><td colspan="6" class="rx-order-empty">Nenhum produto corresponde aos filtros. <button type="button" class="rx-button rx-button-small" data-order-reset="'+esc(key)+'">Limpar filtros</button></td></tr>')+
            '</tbody></table></div>':"")+
          '</article>';
      }).join("");
  }
  function receiptSource(){
    return receipts().filter(r=>normal([r.invoice_number,r.access_key,r.product,r.supplier,r.order_number].join(" ")).includes(normal(store.search)));
  }
  function openReceiptActions(row,x,y){
    if(modal||store.busy||!store.data)return;
    const r=receipts().find(item=>String(item.id)===row.dataset.receiptRow);
    if(!r)return;
    const id=esc(r.id);
    const panel=makeOrderPopup(row,
      '<header class="rx-order-popup-head"><strong>NF-e '+esc(r.invoice_number)+'</strong><small>'+esc(r.supplier||"Emitente não identificado")+' · '+esc(r.product)+'</small></header>'+
      '<div class="rx-order-popup-actions">'+
      (r.gfarm_status==="NAO_ENVIADO"?'<button type="button" class="rx-button" data-action="gfarm" data-id="'+id+'"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 9 15M22 2l-7 20-4-9-9-4 20-7z"/></svg><span>Enviar ao GFARM</span></button>':"")+
      '<button type="button" class="rx-button" data-action="edit-receipt" data-id="'+id+'"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m14 5 5 5M4 20l4-1 12-12-4-4L4 15z"/></svg><span>Editar recebimento</span></button></div>',x,y,"Ações da nota recebida");
    panel.querySelector("button")?.focus({preventScroll:true});
  }
  const noteCheckKey=r=>{const key=String(r.access_key||"").trim();return /^\d{44}$/.test(key)?"nfe:"+key:"receipt:"+String(r.id)};
  function resetNoteCheck(){store.checkingNotes=false;store.checkedNotes.clear()}
  // Conferência rápida: a busca recebe a próxima digitação, sem roubar
  // o foco de campos editáveis, atalhos, formulários ou filtros abertos.
  function noteReviewActive(){
    return store.checkingNotes&&store.tab==="notas"&&!!store.data&&!store.busy&&!modal&&!orderPopup&&!columnGesture&&
      !document.querySelector(".nh-confirm-dialog,#nh-draft-dock");
  }
  function editableForReview(target){
    return !!(target?.isContentEditable||target?.closest?.("textarea,select,[contenteditable]:not([contenteditable='false']),[role='textbox'],[role='combobox'],input:not([type]),input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=hidden])"));
  }
  function noteReviewSearch(){
    const search=$("#rx-search");
    if(!search||search.disabled)return null;
    search.focus({preventScroll:true});
    search.setSelectionRange(search.value.length,search.value.length);
    return search;
  }
  function reviewTypingKey(e){
    if(e.defaultPrevented||e.isComposing||e.ctrlKey||e.metaKey||e.altKey||e.key==="Dead"||e.key==="Process")return false;
    if(editableForReview(e.target)||editableForReview(document.activeElement))return false;
    // Preservar o acionamento nativo de botões/checkboxes pela barra de espaço.
    if(e.key===" "&&e.target?.closest?.("button,input,[role='button'],a"))return false;
    return e.key==="Backspace"||Array.from(e.key||"").length===1;
  }
  document.addEventListener("keydown",e=>{
    if(!noteReviewActive()||!reviewTypingKey(e))return;
    const search=noteReviewSearch();
    if(!search)return;
    e.preventDefault();
    const end=search.value.length;
    if(e.key==="Backspace"){
      const chars=Array.from(search.value);chars.pop();search.value=chars.join("");
      search.setSelectionRange(search.value.length,search.value.length);
    }else search.setRangeText(e.key,end,end,"end");
    search.dispatchEvent(new Event("input",{bubbles:true}));
  });

  function refreshNoteChecks(){
    const visible=new Set();
    document.querySelectorAll("[data-note-check]").forEach(box=>{
      const key=box.dataset.noteCheck;visible.add(key);
      box.checked=store.checkedNotes.has(key);box.closest("tr")?.classList.toggle("is-checked",box.checked);
    });
    const count=[...visible].filter(k=>store.checkedNotes.has(k)).length;
    const label=$("#rx-note-check-count");if(label)label.textContent=count+" de "+visible.size+" notas visíveis marcadas"+(store.checkedNotes.size>count?" · "+store.checkedNotes.size+" no total":"");
  }
  function renderNotes(){
    const view=store.notesView,source=receiptSource(),data=orderFiltered(source,view,receiptColumns);
    const checking=store.checkingNotes;
    const columns='<colgroup>'+(checking?'<col class="rx-note-check-col">':"")+receiptColumns.map(c=>'<col class="'+c.cls+'">').join("")+'</colgroup>'+
      '<thead><tr>'+(checking?'<th scope="col" class="rx-note-check-cell" aria-label="Marcação temporária">✓</th>':"")+receiptColumns.map(col=>{
        const sort=view.sort?.key===col.key?view.sort.dir:null,filtered=view.filters.has(col.key);
        return '<th scope="col"'+(sort?' aria-sort="'+(sort==="asc"?"ascending":"descending")+'"':"")+' class="'+(col.numeric?"rx-number":"")+'">'+
          '<button type="button" class="rx-order-filter'+(filtered||sort?' is-active':'')+'" data-filter-table="notes" data-order-filter="'+col.key+'" aria-expanded="false" aria-label="Filtrar e classificar '+esc(col.label)+'"><span>'+esc(col.label)+'</span>'+(sort?sortIcon(sort):"")+filterIcon+'</button></th>';
      }).join("")+'</tr></thead>';
    return '<div class="rx-note-review-bar"><button type="button" class="rx-button '+(checking?"rx-button-primary":"")+'" data-note-review-toggle aria-pressed="'+checking+'">'+(checking?"Encerrar conferência":"Conferência")+'</button>'+(checking?'<span id="rx-note-check-count" role="status"></span><button type="button" class="rx-button rx-button-small" data-note-review-clear>Limpar marcações</button>':"")+'</div><div class="rx-group"><div class="rx-group-table rx-notes-table'+(checking?" is-checking":"")+'"><table class="rx-table">'+columns+'<tbody>'+
      (data.length?data.map(r=>'<tr class="rx-receipt-line'+(checking&&store.checkedNotes.has(noteCheckKey(r))?" is-checked":"")+'" data-receipt-row="'+esc(r.id)+'" tabindex="0" aria-label="'+esc("NF-e "+r.invoice_number+" · "+r.product+" · duplo clique ou Enter para ações")+'">'+
        (checking?'<td class="rx-note-check-cell"><input type="checkbox" data-note-check="'+esc(noteCheckKey(r))+'" aria-label="Marcar NF-e '+esc(r.invoice_number)+'"'+(store.checkedNotes.has(noteCheckKey(r))?" checked":"") +'></td>':"")+
        '<td><strong>'+esc(r.invoice_number)+'</strong><small class="rx-note-key" title="'+esc(r.access_key||"Sem chave")+'">'+esc(r.access_key||"Sem chave")+'</small></td>'+
        '<td>'+esc(dateBr(r.received_date))+'</td>'+
        '<td><strong>'+esc(r.supplier||"Emitente não identificado")+'</strong></td>'+
        '<td>'+esc(r.product)+'</td>'+
        '<td>'+esc(r.order_number)+'</td><td class="rx-number">'+qty(r.received_qty)+' '+esc(r.unit)+'</td>'+
        '<td><span class="rx-pill">'+esc(r.gfarm_status||"NAO_ENVIADO").replaceAll("_"," ")+'</span></td></tr>').join(""):
        '<tr><td colspan="'+(checking?8:7)+'" class="rx-order-empty">'+(view.filters.size?'Nenhuma nota corresponde aos filtros. <button type="button" class="rx-button rx-button-small" data-order-reset="notes" data-filter-table="notes">Limpar filtros</button>':"Nenhuma nota encontrada.")+'</td></tr>')+
      '</tbody></table></div></div>';
  }

  function renderPending(){
    const entries=store.pending.filter(x=>normal([x.invoice_number,x.supplier,x.product,x.access_key].join(" ")).includes(normal(store.search)));
    if(!entries.length)return blank("Nenhum item sem pedido","Itens de NF-e aguardando vínculo aparecerão aqui.");
    return '<div class="rx-group"><div class="rx-group-table"><table class="rx-table"><thead><tr>'+
      '<th>Nota</th><th>Emitente</th><th>Produto</th><th>Quantidade</th><th></th></tr></thead><tbody>'+
      entries.map(p=>'<tr><td><strong>'+esc(p.invoice_number)+'</strong></td>'+
        '<td>'+esc(p.supplier)+'</td><td>'+esc(p.product)+'</td>'+
        '<td>'+qty(p.quantity)+' '+esc(p.unit)+'</td>'+
        '<td><button class="rx-button rx-button-small" data-action="assign" data-id="'+p.id+'">Vincular pedido</button></td></tr>').join("")+
      '</tbody></table></div></div>';
  }
  function render(){
    clearColumnGesture(true);
    closeOrderPopup();
    renderControlSelect();
    $("#rx-content").hidden=!store.data;
    if(!store.data){
      document.querySelectorAll(".rx-actions [data-action],.rx-actions [data-rx-menu]").forEach(button=>button.disabled=true);
      return;
    }
    document.querySelectorAll(".rx-actions [data-action],.rx-actions [data-rx-menu]").forEach(button=>button.disabled=false);
    renderMetrics();
    document.querySelectorAll("[data-tab]").forEach(button=>{
      const selected=button.dataset.tab===store.tab;
      button.classList.toggle("is-active",selected);
      if(selected)button.setAttribute("aria-current","page");
      else button.removeAttribute("aria-current");
    });
    $("#rx-results").innerHTML=store.tab==="pedidos"?renderOrders():
      store.tab==="notas"?renderNotes():renderPending();
    decorateReceiptTables();
    if(store.tab==="notas"&&store.checkingNotes)refreshNoteChecks();
  }
  async function loadAll(preferred){
    const ticket=++store.revision;
    store.data=null;store.pending=[];$("#rx-content").hidden=true;
    renderMetrics();
    loading();
    try{
      const state=await api("/api/state");
      if(ticket!==store.revision)return;
      store.boards=state.boards||[];
      store.controls=(state.controls||[]).filter(c=>c.mode==="recebimento");
      const ids=new Set(store.controls.map(c=>Number(c.id)));
      const desired=Number(preferred||cid());
      store.controlId=ids.has(desired)?desired:(store.controls[0]?.id||null);
      renderControlSelect();
      if(!store.controlId){
        status("Nenhum controle de Recebimentos cadastrado.");
        $("#rx-results").innerHTML=blank("Cadastre o primeiro recebimento","Crie o controle e comece a registrar pedidos.");
        $("#rx-content").hidden=false;
        $("#rx-metrics").replaceChildren();
        document.querySelectorAll(".rx-actions [data-action],.rx-actions [data-rx-menu]").forEach(button=>button.disabled=true);
        $("#rx-results").innerHTML='<div class="rx-blank"><strong>Primeiro acesso</strong>'+
          '<p>Crie um controle de Recebimentos para começar.</p>'+
          '<button type="button" data-action="create-control" class="rx-button rx-button-primary">Criar Recebimentos</button></div>';
        return;
      }
      const [data,pending]=await Promise.all([
        api(route()),
        api(route("/xml/pending")).catch(()=>({items:[]}))
      ]);
      if(ticket!==store.revision)return;
      store.data=data;
      store.pending=pending.items||[];
      status("");
      render();
    }catch(e){
      if(ticket!==store.revision)return;
      status("Não consegui consultar o motor de Recebimentos.");
      $("#rx-results").innerHTML=blank("Conexão indisponível",e.message);
      toast(e.message,true);
    }
  }
  async function refresh(){
    if(!cid())return loadAll();
    // Atualiza apenas o módulo corrente. Não mostra a home de Controles.
    const ticket=++store.revision;
    try{
      const [data,pending]=await Promise.all([
        api(route()),api(route("/xml/pending")).catch(()=>({items:[]}))
      ]);
      if(ticket!==store.revision)return;
      store.data=data;store.pending=pending.items||[];
      status("");render();
    }catch(e){if(ticket===store.revision)toast(e.message,true)}
  }
  function openItem(item,registration="product"){
    const old=!!item;
    const content='<div class="rx-form-grid">'+
      field("Número do pedido","order_number",item?.order_number||"",'required maxlength="100"')+
      field("Fornecedor","supplier",item?.supplier||"",'maxlength="160"')+
      field("Produto","product",item?.product||"",'required maxlength="160"',true)+
      field("Quantidade pedida","ordered_qty",item?.ordered_qty||"",'required inputmode="decimal" placeholder="Ex.: 250,5"')+
      field("Unidade","unit",item?.unit||"",'required maxlength="12" placeholder="Ex.: L, kg, DOS, un"')+
      '</div>'+
      (old?'<p class="rx-help">Produto com entregas registradas não pode ter quantidade menor que o já recebido.</p>':"");
    const view=dialog(old?"Editar produto do pedido":registration==="order"?"Cadastrar pedido manual":"Cadastrar produto",
      "O saldo será calculado automaticamente a partir das entregas.",content,async f=>{
        const payload={
          order_number:f.get("order_number"),supplier:f.get("supplier"),
          product:f.get("product"),ordered_qty:dec(f.get("ordered_qty")),unit:f.get("unit")
        };
        await api(old?"/api/receiving-items/"+item.id:route("/items"),old?"PUT":"POST",payload);
        await refresh();toast(old?"Produto atualizado.":"Produto cadastrado.");
      },old?"Salvar alterações":"Adicionar produto");
    if(old&&!item.closed){
      const buttons=view.mask.querySelector(".rx-dialog-foot");
      const drop=document.createElement("button");drop.type="button";
      drop.className="rx-button rx-button-danger";drop.textContent="Excluir";
      drop.addEventListener("click",async()=>{
        try{await api("/api/receiving-items/"+item.id,"DELETE");closeDialog();await refresh();toast("Produto excluído.");}
        catch(e){toast(e.message,true)}
      });
      buttons.prepend(drop);
      const done=document.createElement("button");done.type="button";
      done.className="rx-button";done.textContent="Concluir pedido";
      done.addEventListener("click",async()=>{
        try{await api("/api/receiving-items/"+item.id+"/complete","POST",{});closeDialog();await refresh();toast("Pedido concluído.");}
        catch(e){toast(e.message,true)}
      });
      buttons.prepend(done);
    }
  }
  function fiscalFields(record,item){
    let fiscal={};
    try{fiscal=JSON.parse(record?.fiscal_json||"{}")||{}}catch{}
    return '<div class="rx-form-grid">'+
      field("Data do recebimento","date",record?.received_date||today(),'type="date" required')+
      field("Número da NF-e","invoice_number",record?.invoice_number||"",'required maxlength="100"')+
      field("Quantidade recebida ("+esc(item?.unit||"un")+")","quantity",record?.received_qty||"",'required inputmode="decimal"')+
      field("Chave de acesso da NF-e (44 dígitos)","access_key",record?.access_key||"",'inputmode="numeric" pattern="[0-9]{44}" maxlength="44"',true)+
      field("Fornecedor/emitente","fornecedor",fiscal.fornecedor||record?.invoice_issuer||item?.supplier||"",'maxlength="160"')+
      field("CPF/CNPJ do emitente","documento_fornecedor",fiscal.documento_fornecedor||record?.invoice_issuer_document||"",'maxlength="18"')+
      field("Série","serie",fiscal.serie||"",'maxlength="20"')+
      field("Emissão","data_emissao",fiscal.data_emissao||today(),'type="date"')+
      field("Custo unitário (R$)","valor_unitario",fiscal.valor_unitario||"",'inputmode="decimal"')+
      field("Código do produto","codigo_produto",fiscal.codigo_produto||"",'maxlength="100"')+
      field("CFOP","cfop",fiscal.cfop||"",'maxlength="10"')+
      field("NCM","ncm",fiscal.ncm||"",'maxlength="12"')+
      field("Lote","lote",fiscal.lote||"",'maxlength="100"')+
      field("Validade","validade",fiscal.validade||"",'type="date"')+
      field("Observação","notes",record?.notes||"",'maxlength="1200"',true)+
      '</div>';
  }
  function openReceipt(item,record){
    if(!item){toast("Produto do pedido não encontrado.",true);return}
    const old=!!record;
    const title=(old?"Editar entrega":"Registrar entrega")+" · "+item.product;
    const view=dialog(title,"Pedido "+item.order_number+" · Saldo "+qty(item.remaining_qty)+" "+item.unit,
      fiscalFields(record,item),async f=>{
        const payload=normalizeFiscal(f);
        await api(old?"/api/receiving-receipts/"+record.id:
          "/api/receiving-items/"+item.id+"/receipts",old?"PUT":"POST",payload);
        await refresh();
        toast(old?"Recebimento atualizado.":"Entrega registrada. Saldo atualizado.");
      },old?"Salvar alterações":"Registrar recebimento");
    if(old){
      const foot=view.mask.querySelector(".rx-dialog-foot");
      const del=document.createElement("button");del.type="button";
      del.className="rx-button rx-button-danger";del.textContent="Excluir entrega";
      del.addEventListener("click",async()=>{
        try{await api("/api/receiving-receipts/"+record.id,"DELETE");closeDialog();await refresh();toast("Entrega excluída.");}
        catch(e){toast(e.message,true)}
      });
      foot.prepend(del);
    }
  }
  function openAssign(p){
    const pending=items().filter(x=>!x.closed&&Number(x.remaining_qty)>0);
    if(!pending.length){toast("Não existem pedidos com saldo disponível.",true);return}
    const body='<div class="rx-form-grid">'+
      select("Produto/pedido de destino","item_id",
        pending.map(i=>[i.id,i.supplier+" · "+i.order_number+" · "+i.product+
          " (falta "+qty(i.remaining_qty)+" "+i.unit+")"]),"",true)+
      field("Quantidade equivalente na unidade do pedido (somente se necessário)",
        "manual_quantity","",'inputmode="decimal"',true)+
      '</div><p class="rx-help">Quantidade original: '+qty(p.quantity)+" "+esc(p.unit)+
      ". Se a unidade do pedido for diferente, informe a equivalência exata.</p>";
    dialog("Vincular NF-e sem pedido",p.product,body,async f=>{
      await api(route("/xml/pending/"+p.id+"/assign"),"POST",{
        item_id:Number(f.get("item_id")),
        manual_quantity:f.get("manual_quantity")?dec(f.get("manual_quantity")):null
      });
      await refresh();toast("NF-e vinculada ao pedido.");
    },"Vincular e registrar");
  }
  function openControlCreation(){
    const boards=store.boards||[];
    const opts=[...boards.map(b=>[b.id,b.name]),["new","Criar nova pasta RECEBIMENTOS"]];
    dialog("Criar controle de recebimentos",
      "A estrutura será criada no motor existente, sem modificar nenhum controle antigo.",
      '<div class="rx-form-grid">'+
        field("Nome do controle","name","Recebimento de Produtos",'required maxlength="150"')+
        select("Pasta","board_id",opts,boards[0]?.id||"new")+
        '</div>',async f=>{
        let bid=f.get("board_id");
        if(bid==="new"){
          const response=await api("/api/boards","POST",{name:"RECEBIMENTOS"});
          bid=response.id;
        }
        const r=await api("/api/controls","POST",{
          name:f.get("name"),board_id:Number(bid),mode:"recebimento",
          fields:[{key:"data",label:"Data",type:"date",required:true},
                  {key:"descricao",label:"Descrição",type:"text",required:true}],
          rules:[],types:[{key:"entrada",label:"Entrada",direction:1,source:"manual"},
                          {key:"saida",label:"Saída",direction:-1,source:"manual"}]
        });
        await loadAll(r.id);toast("Controle de recebimentos criado.");
      },"Criar controle");
  }
  function openManualInvoice(){
    const openItems=items().filter(p=>!p.closed&&Number(p.remaining_qty)>0);
    if(!openItems.length){toast("Cadastre pedidos com saldo disponível antes de registrar a NF-e.",true);return}
    const rows=[];
    const byId=new Map(openItems.map(p=>[String(p.id),p]));
    const labelFor=p=>String(p.product||"")+" · "+String(p.supplier||"")+" · "+String(p.order_number||"")+" ("+String(p.unit||"")+")";
    const candidates=openItems.slice().sort((a,b)=>labelFor(a).localeCompare(labelFor(b),"pt-BR",{numeric:true,sensitivity:"base"}));
    let nextLineId=0,origemArquivo="manual";
    const common='<section class="rx-invoice-section">'+
      '<div class="rx-invoice-section-head"><h3>Itens da nota</h3><small id="rx-invoice-count"></small></div>'+
      '<div id="rx-invoice-lines"></div>'+
      '<div class="rx-invoice-totalbar"><button type="button" id="rx-add-line" class="rx-button">+ Adicionar item</button>'+
      '<div class="rx-invoice-total"><small>Total dos itens</small><strong id="rx-invoice-total">R$ 0,00</strong></div></div></section>'+
      '<section class="rx-invoice-section"><div class="rx-invoice-section-head"><h3>Dados da nota</h3></div>'+
      '<div class="rx-invoice-meta">'+
      field("Fornecedor emitente","fornecedor","",'required maxlength="160"')+
      field("Número da NF-e","invoice_number","",'required maxlength="100"')+
      field("Série","serie","",'maxlength="20"')+
      field("CNPJ/CPF emitente","documento_fornecedor","",'required maxlength="18"')+
      field("Data de emissão","data_emissao",today(),'type="date" required')+
      field("Data de recebimento","date",today(),'type="date" required')+
      field("Chave da NF-e (44 dígitos)","access_key","",'required pattern="[0-9]{44}" maxlength="44" inputmode="numeric"',true)+
      field("Observação","notes","",'maxlength="1200"',true)+
      '</div><details class="rx-invoice-pdf"><summary>Preencher dados a partir de um DANFE PDF (opcional)</summary>'+
      '<label class="rx-field"><span>Importar DANFE</span><input id="rx-nfe-pdf" type="file" accept=".pdf,application/pdf"></label></details></section>';
    const ctx=dialog("Lançar NF-e manual","",common,async f=>{
      const payload={
        date:f.get("date"),invoice_number:f.get("invoice_number"),
        access_key:f.get("access_key"),fornecedor:f.get("fornecedor"),
        documento_fornecedor:f.get("documento_fornecedor"),serie:f.get("serie"),
        data_emissao:f.get("data_emissao"),origem_arquivo:origemArquivo,notes:f.get("notes"),
        items:rows.map(i=>{
          const id=String(f.get("item_id_"+i)||"");
          if(!byId.has(id))throw new Error("Selecione um produto válido em cada item.");
          return {
            item_id:Number(id),quantity:dec(f.get("quantity_"+i)),
            valor_unitario:String(f.get("valor_unitario_"+i)||"").trim().replace(",","."),
            codigo_produto:f.get("codigo_produto_"+i)||"",
            cfop:f.get("cfop_"+i)||"",ncm:f.get("ncm_"+i)||"",
            lote:f.get("lote_"+i)||"",validade:f.get("validade_"+i)||""
          };
        })
      };
      await api(route("/invoice"),"POST",payload);
      await refresh();toast("NF-e registrada com "+rows.length+" produto(s).");
    },"Confirmar NF-e","invoice");
    const place=ctx.mask.querySelector("#rx-invoice-lines");
    const numeric=raw=>{
      const v=String(raw??"").trim().replace(",",".");
      return /^\d+(?:\.\d+)?$/.test(v)&&Number.isFinite(Number(v))?Number(v):null;
    };
    function updateTotals(){
      let cents=0,missing=0;
      for(const row of place.querySelectorAll("[data-line]")){
        const i=row.dataset.line,q=numeric(ctx.form.elements.namedItem("quantity_"+i).value),
          v=numeric(ctx.form.elements.namedItem("valor_unitario_"+i).value);
        const valid=q!==null&&q>0&&v!==null;
        const lineCents=valid?Math.round((q*v+Number.EPSILON)*100):0;
        row.querySelector("[data-line-total]").textContent=valid?money(lineCents/100):"—";
        cents+=lineCents;if(!valid)missing++;
      }
      ctx.mask.querySelector("#rx-invoice-total").textContent=money(cents/100)+(missing?" · parcial":"");
      ctx.mask.querySelector("#rx-invoice-count").textContent=rows.length+" item(ns)";
    }
    const lineHtml=i=>'<article class="rx-invoice-line" data-line="'+i+'">'+
      '<div class="rx-invoice-line-grid">'+
      '<div class="rx-field rx-invoice-product"><label for="rx-invoice-search-'+i+'">Produto / pedido</label>'+
      '<input id="rx-invoice-search-'+i+'" data-product-search type="search" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="rx-invoice-options-'+i+'" placeholder="Digite produto, fornecedor ou pedido" required>'+
      '<input type="hidden" name="item_id_'+i+'" value="">'+
      '<div id="rx-invoice-options-'+i+'" class="rx-invoice-options" role="listbox" hidden></div></div>'+
      field("Quantidade","quantity_"+i,"",'required inputmode="decimal" pattern="[0-9]+([.,][0-9]{1,3})?"')+
      field("Valor unitário (R$)","valor_unitario_"+i,"",'inputmode="decimal" pattern="[0-9]+([.,][0-9]+)?"')+
      '<div class="rx-field rx-invoice-subtotal"><span>Subtotal</span><output data-line-total>—</output></div>'+
      '<button type="button" class="rx-button rx-button-small rx-invoice-remove" data-remove-line="'+i+'" aria-label="Remover item" title="Remover item">×</button></div>'+
      '<small class="rx-invoice-balance" data-balance></small>'+
      '<details class="rx-invoice-details"><summary>Detalhes fiscais do item</summary><div class="rx-invoice-details-grid">'+
      field("Código produto","codigo_produto_"+i,"",'maxlength="100"')+
      field("CFOP","cfop_"+i,"",'maxlength="10"')+
      field("NCM","ncm_"+i,"",'maxlength="12"')+
      field("Lote","lote_"+i,"",'maxlength="100"')+
      field("Validade","validade_"+i,"",'type="date"')+
      '</div></details></article>';
    function setupProduct(row,i){
      const search=row.querySelector("[data-product-search]"),list=row.querySelector(".rx-invoice-options"),
        hidden=ctx.form.elements.namedItem("item_id_"+i),balance=row.querySelector("[data-balance]");
      let matches=[],highlight=-1;
      const hide=()=>{list.hidden=true;search.setAttribute("aria-expanded","false");search.removeAttribute("aria-activedescendant")};
      function choose(p){
        hidden.value=String(p.id);search.value=labelFor(p);search.setCustomValidity("");
        balance.textContent="Saldo disponível: "+qty(p.remaining_qty)+" "+String(p.unit||"");
        const supplier=ctx.form.elements.namedItem("fornecedor");
        if(!supplier.value.trim())supplier.value=p.supplier||"";
        hide();ctx.form.elements.namedItem("quantity_"+i).focus();
      }
      function paint(){
        const terms=normal(search.value).split(/\s+/).filter(Boolean);
        matches=candidates.filter(p=>terms.every(t=>normal(labelFor(p)).includes(t))).slice(0,60);
        highlight=-1;
        list.innerHTML=matches.length?matches.map((p,j)=>
          '<button type="button" role="option" aria-selected="false" id="rx-invoice-option-'+i+'-'+j+'" data-option="'+j+'" class="rx-invoice-option">'+
          '<strong>'+esc(p.product)+'</strong><small>'+esc(p.supplier)+' · '+esc(p.order_number)+' · Saldo '+qty(p.remaining_qty)+' '+esc(p.unit)+'</small></button>').join(""):
          '<div class="rx-invoice-no-match">Nenhum pedido com saldo encontrado.</div>';
        list.hidden=false;search.setAttribute("aria-expanded","true");
      }
      function mark(j){
        if(!matches.length)return;
        highlight=(j+matches.length)%matches.length;
        list.querySelectorAll("[data-option]").forEach((b,k)=>{b.classList.toggle("is-highlighted",k===highlight);b.setAttribute("aria-selected",String(k===highlight))});
        const active=list.querySelector('[data-option="'+highlight+'"]');
        if(active){search.setAttribute("aria-activedescendant",active.id);active.scrollIntoView({block:"nearest"})}
      }
      search.setCustomValidity("Selecione um produto da lista.");
      search.addEventListener("focus",()=>{if(!hidden.value)paint()});
      search.addEventListener("input",()=>{hidden.value="";balance.textContent="";search.setCustomValidity("Selecione um produto da lista.");paint()});
      search.addEventListener("keydown",e=>{
        if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();if(list.hidden)paint();mark(highlight<0?(e.key==="ArrowDown"?0:matches.length-1):highlight+(e.key==="ArrowDown"?1:-1))}
        else if(e.key==="Enter"&&!list.hidden){e.preventDefault();if(highlight>=0&&matches[highlight])choose(matches[highlight]);else if(matches.length===1)choose(matches[0])}
        else if(e.key==="Escape"&&!list.hidden){e.preventDefault();e.stopPropagation();hide()}
      });
      list.addEventListener("pointerdown",e=>{if(e.target.closest("[data-option]"))e.preventDefault()});
      list.addEventListener("click",e=>{const b=e.target.closest("[data-option]");if(b&&matches[Number(b.dataset.option)])choose(matches[Number(b.dataset.option)])});
      row.querySelector(".rx-invoice-product").addEventListener("focusout",()=>{setTimeout(()=>{if(!row.querySelector(".rx-invoice-product").contains(document.activeElement))hide()},0)});
      row.addEventListener("rx-hide-options",hide);
    }
    ctx.mask.querySelector("#rx-add-line").addEventListener("click",()=>{
      if(rows.length>=150){toast("Limite de 150 produtos por NF-e do formulário atual.",true);return}
      const i=nextLineId++;rows.push(i);
      place.insertAdjacentHTML("beforeend",lineHtml(i));
      const row=place.lastElementChild;setupProduct(row,i);updateTotals();
      row.querySelector("[data-product-search]").focus();
    });
    place.addEventListener("input",e=>{
      if(e.target.name?.startsWith("quantity_")||e.target.name?.startsWith("valor_unitario_"))updateTotals();
    });
    place.addEventListener("click",e=>{
      const remove=e.target.closest("[data-remove-line]");
      if(!remove)return;
      if(rows.length===1)return toast("A NF-e precisa ter pelo menos um produto.",true);
      const i=Number(remove.dataset.removeLine),position=rows.indexOf(i);
      if(position<0)return;
      rows.splice(position,1);remove.closest("[data-line]")?.remove();updateTotals();
    });
    ctx.mask.addEventListener("click",e=>{
      for(const row of place.querySelectorAll("[data-line]")){
        if(!row.querySelector(".rx-invoice-product").contains(e.target))row.dispatchEvent(new Event("rx-hide-options"));
      }
    });
    ctx.mask.querySelector("#rx-add-line").click();
    ctx.mask.querySelector("#rx-nfe-pdf").addEventListener("change",async e=>{
      const file=e.currentTarget.files?.[0];
      if(!file)return;
      try{
        if(file.size>7*1024*1024)throw new Error("O DANFE PDF deve ter no máximo 7 MB.");
        const report=await window.NHReceivingImports.readFiscalPDF(ui,file);
        for(const key of ["invoice_number","serie","data_emissao","access_key",
                          "fornecedor","documento_fornecedor"]){
          const input=ctx.form.elements.namedItem(key);
          if(report[key]&&input)input.value=String(report[key]);
        }
        const f=new FormData(ctx.form);
        rows.forEach(i=>{
          const item=items().find(p=>p.id===Number(f.get("item_id_"+i)));
          if(!item)return;
          const match=(report.products||[]).filter(p=>
            normal(p.produto)===normal(item.product)&&normal(p.unidade)===normal(item.unit));
          if(match.length!==1)return;
          for(const [key,col] of [["valor_unitario","valor_unitario"],["codigo_produto","codigo_produto"],
                                   ["cfop","cfop"],["ncm","ncm"]]){
            const input=ctx.form.elements.namedItem(key+"_"+i);
            if(input&&!input.value&&match[0][col])input.value=String(match[0][col]);
          }
        });
        updateTotals();
        origemArquivo="pdf";
        toast("DANFE lido. Revise os dados da nota e dos produtos antes de confirmar.");
        if(report.warnings?.length)toast(report.warnings.join(" | "),true);
      }catch(error){toast("Falha ao ler DANFE: "+error.message,true)}
    });
  }
  async function sendGFARM(id){
    const target=receipts().find(r=>Number(r.id)===Number(id));
    if(!target)return toast("Nota fiscal não encontrada.",true);
    if(target.gfarm_status!=="NAO_ENVIADO")
      return toast("Esta nota já possui solicitação no GFARM.",true);
    // O motor agrupa os itens pela chave exata da NF-e. Enviar um só ID
    // poderia deixar os demais produtos da mesma nota fora do GFARM.
    const group=target.gfarm_note_key
      ? receipts().filter(r=>r.gfarm_note_key===target.gfarm_note_key &&
                             r.gfarm_status==="NAO_ENVIADO")
      : [target];
    const ids=[...new Set(group.map(r=>Number(r.id)))].filter(Number.isSafeInteger);
    if(!ids.length)return toast("Nenhum produto disponível para envio.",true);
    try{
      await api(route("/gfarm/send"),"POST",{receipt_ids:ids});
      await refresh();toast("NF-e enviada ao GFARM com "+ids.length+" item(ns).");
    }catch(e){toast(e.message,true)}
  }
  function quickSummary(){
    const source=items().slice();
    if(!source.length)return toast("Ainda não há pedidos cadastrados.",true);
    const supplierOf=p=>normal(p.supplier)||"sem fornecedor";
    const orderOf=p=>JSON.stringify([supplierOf(p),String(p.order_number??"")]);
    const supplierOptions=new Map(),orderOptions=new Map();
    for(const p of source){
      supplierOptions.set(supplierOf(p),String(p.supplier||"Fornecedor não informado"));
      orderOptions.set(orderOf(p),String(p.order_number||"Sem número")+" · "+String(p.supplier||"Fornecedor não informado"));
    }
    const sorted=map=>[...map].sort((a,b)=>a[1].localeCompare(b[1],"pt-BR",{numeric:true,sensitivity:"base"}));
    const filters=[
      {key:"supplier",label:"Fornecedores",values:sorted(supplierOptions),get:supplierOf},
      {key:"order",label:"Pedidos",values:sorted(orderOptions),get:orderOf},
      {key:"status",label:"Situação",values:["Não recebido","Parcial","Concluído"].map(x=>[x,x]),get:orderStatus}
    ];
    const selection=new Map(filters.map(f=>[f.key,new Set(f.values.map(([v])=>v))]));
    // O mesmo recorte alimenta as tabelas e o XLSX; nada é somado entre unidades.
    function grouped(query){
      const terms=normal(query).split(/\s+/).filter(Boolean);
      const groups=new Map();
      for(const item of source){
        const searchable=normal([item.supplier,item.order_number,item.product].join(" "));
        if(!terms.every(term=>searchable.includes(term)))continue;
        if(!filters.every(f=>selection.get(f.key).has(f.get(item))))continue;
        const key=orderOf(item);
        if(!groups.has(key))groups.set(key,{supplier:item.supplier,order:item.order_number,items:[]});
        groups.get(key).items.push(item);
      }
      return groups;
    }
    function summaryHTML(groups){
      const blocks=[...groups.values()].map(g=>
        '<section class="rx-summary-card"><h3>'+esc(g.supplier)+' <span>· Pedido '+esc(g.order)+'</span></h3>'+
        '<table class="rx-summary-table"><colgroup><col class="rx-summary-product"><col><col><col></colgroup><thead><tr>'+
        '<th scope="col">Produto</th><th scope="col">Pedido</th><th scope="col">Recebido</th><th scope="col">Falta receber</th></tr></thead><tbody>'+
        g.items.map(p=>'<tr><td>'+esc(p.product)+'</td>'+
          '<td class="rx-summary-number" data-label="Pedido">'+qty(p.ordered_qty)+' '+esc(p.unit)+'</td>'+
          '<td class="rx-summary-number" data-label="Recebido">'+qty(p.received_qty)+' '+esc(p.unit)+'</td>'+
          '<td class="rx-summary-number" data-label="Falta receber">'+qty(p.remaining_qty)+' '+esc(p.unit)+'</td></tr>').join("")+
        '</tbody></table></section>').join("");
      return blocks||'<div class="rx-summary-empty" role="status">Nenhum produto corresponde aos filtros selecionados.</div>';
    }
    const view=dialog("Resumo rápido dos recebimentos","",
      '<div id="rx-summary-results" class="rx-summary-list">'+summaryHTML(grouped(""))+'</div>',null,"Salvar","summary");
    const search=view.mask.querySelector("#rx-summary-search"),
      exportButton=view.mask.querySelector("#rx-summary-export"),
      results=view.mask.querySelector("#rx-summary-results");
    // Painel compacto independente da área rolável do resumo.
    const filterBar=document.createElement("div");
    filterBar.className="rx-summary-filters";
    filterBar.innerHTML=filters.map(f=>
      '<details class="rx-summary-filter" data-summary-filter="'+f.key+'"><summary><span>'+esc(f.label)+'</span><small data-summary-count>Todos</small>'+filterIcon+'</summary>'+
      '<div class="rx-summary-filter-panel">'+
      '<input type="search" class="rx-summary-filter-search" placeholder="Pesquisar '+esc(f.label.toLowerCase())+'…" aria-label="Pesquisar '+esc(f.label.toLowerCase())+'">'+
      '<label class="rx-summary-choice"><input type="checkbox" data-summary-all checked><strong>Selecionar todos</strong></label>'+
      '<div class="rx-summary-filter-options">'+f.values.map(([v,label],i)=>'<label class="rx-summary-choice"><input type="checkbox" data-summary-value="'+i+'" checked><span>'+esc(label)+'</span></label>').join("")+'</div></div></details>'
    ).join("")+'<button type="button" class="rx-button" data-summary-reset>Limpar filtros</button><small class="rx-summary-count" aria-live="polite"></small>';
    view.mask.querySelector(".rx-summary-toolbar").after(filterBar);
    const panels=[...filterBar.querySelectorAll("details")];
    const reset=filterBar.querySelector("[data-summary-reset]");
    const summaryCount=filterBar.querySelector(".rx-summary-count");
    // Os filtros não podem ser recortados pelo formulário ou pela área dos resultados.
    function positionSummaryPanel(panel){
      if(!panel.open)return;
      const anchor=panel.querySelector("summary"),menu=panel.querySelector(".rx-summary-filter-panel");
      const bounds=anchor.getBoundingClientRect(),margin=8;
      const width=Math.min(290,Math.max(0,window.innerWidth-2*margin));
      menu.style.width=width+"px";
      menu.style.left=Math.max(margin,Math.min(bounds.left,window.innerWidth-width-margin))+"px";
      menu.style.maxHeight="";
      const below=window.innerHeight-bounds.bottom-2*margin;
      const above=bounds.top-2*margin;
      const natural=menu.scrollHeight+2;
      const useAbove=below<natural&&above>below;
      const available=Math.max(0,useAbove?above:below);
      menu.style.maxHeight=available+"px";
      menu.style.top=(useAbove?Math.max(margin,bounds.top-menu.offsetHeight-margin):bounds.bottom+margin)+"px";
    }
    const reposition=()=>panels.forEach(positionSummaryPanel);
    const observer=new ResizeObserver(reposition);
    observer.observe(filterBar);
    view.mask.rxCleanup=()=>{observer.disconnect();window.removeEventListener("resize",reposition)};
    window.addEventListener("resize",reposition);
    let exporting=false;
    function update(){
      const groups=grouped(search.value);
      results.innerHTML=summaryHTML(groups);
      exportButton.disabled=exporting||groups.size===0;
      const n=[...groups.values()].reduce((sum,g)=>sum+g.items.length,0);
      summaryCount.textContent=n+" produto(s) · "+groups.size+" pedido(s)";
      view.body.scrollTop=0;
      reposition();
    }
    const refreshPanel=(panel,f)=>{
      const checkboxes=[...panel.querySelectorAll("[data-summary-value]")];
      const selected=selection.get(f.key);
      checkboxes.forEach(c=>c.checked=selected.has(f.values[Number(c.dataset.summaryValue)][0]));
      const visible=checkboxes.filter(c=>!c.closest("label").hidden);
      const all=panel.querySelector("[data-summary-all]");
      const n=visible.filter(c=>c.checked).length;
      all.checked=visible.length>0&&n===visible.length;
      all.indeterminate=n>0&&n<visible.length;all.disabled=!visible.length;
      panel.querySelector("[data-summary-count]").textContent=selected.size===f.values.length?"Todos":selected.size+" de "+f.values.length;
      panel.classList.toggle("is-filtered",selected.size!==f.values.length);
    };
    panels.forEach((panel,i)=>{
      const f=filters[i],box=panel.querySelector(".rx-summary-filter-search");
      panel.addEventListener("toggle",()=>{
        if(panel.open){
          panels.forEach(other=>{if(other!==panel)other.open=false});
          positionSummaryPanel(panel);
        }
      });
      box.addEventListener("input",()=>{
        const q=normal(box.value);
        panel.querySelectorAll("[data-summary-value]").forEach(c=>{
          c.closest("label").hidden=!normal(f.values[Number(c.dataset.summaryValue)][1]).includes(q);
        });
        refreshPanel(panel,f);
      });
      panel.addEventListener("change",e=>{
        const selected=selection.get(f.key);
        if(e.target.matches("[data-summary-all]")){
          panel.querySelectorAll("[data-summary-value]").forEach(c=>{
            if(c.closest("label").hidden)return;
            const v=f.values[Number(c.dataset.summaryValue)][0];
            if(e.target.checked)selected.add(v);else selected.delete(v);
          });
        }else if(e.target.matches("[data-summary-value]")){
          const v=f.values[Number(e.target.dataset.summaryValue)][0];
          if(e.target.checked)selected.add(v);else selected.delete(v);
        }else return;
        refreshPanel(panel,f);update();
      });
      refreshPanel(panel,f);
    });
    view.mask.addEventListener("click",e=>{
      if(!e.target.closest(".rx-summary-filter"))panels.forEach(p=>p.open=false);
    });
    reset.addEventListener("click",()=>{
      filters.forEach((f,i)=>{
        selection.set(f.key,new Set(f.values.map(([v])=>v)));
        const panel=panels[i];panel.querySelector(".rx-summary-filter-search").value="";
        panel.querySelectorAll(".rx-summary-choice").forEach(c=>c.hidden=false);
        panel.open=false;refreshPanel(panel,f);
      });
      search.value="";update();
    });
    search.addEventListener("input",update);
    update();
    exportButton.addEventListener("click",async()=>{
      if(exporting)return;
      const groups=grouped(search.value);
      const rows=[...groups.values()].flatMap(group=>group.items.map(p=>[
        String(p.supplier??""),String(p.order_number??""),String(p.product??""),String(p.unit??""),
        Number(p.ordered_qty||0),Number(p.received_qty||0),Number(p.remaining_qty||0)
      ]));
      if(!rows.length)return;
      exporting=true;exportButton.disabled=true;exportButton.textContent="Gerando…";
      try{
        const response=await fetch("/central/api/recebimentos/resumo.xlsx",{
          method:"POST",credentials:"same-origin",cache:"no-store",
          headers:{"Content-Type":"application/json","Accept":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
          body:JSON.stringify({rows})
        });
        if(!response.ok)throw new Error("Não foi possível exportar o resumo.");
        const url=URL.createObjectURL(await response.blob());
        const link=document.createElement("a");
        link.href=url;link.download="resumo_recebimentos.xlsx";
        document.body.append(link);link.click();link.remove();
        setTimeout(()=>URL.revokeObjectURL(url),30000);
        toast("Resumo exportado.");
      }catch(error){toast(error.message,true);}
      finally{
        exporting=false;exportButton.textContent="↓ Exportar Excel";
        exportButton.disabled=grouped(search.value).size===0;
      }
    });
    search.focus({preventScroll:true});
  }
  function renameControl(){
    const current=currentControl();
    if(!current)return toast("Selecione um controle.",true);
    dialog("Renomear controle","Os pedidos, notas e históricos permanecem vinculados ao mesmo controle.",
      field("Nome do controle","name",current.name,'required maxlength="150"',true),
      async f=>{
        await api("/api/controls/"+current.id+"/rename","PATCH",{name:String(f.get("name")||"").trim()});
        await loadAll(current.id);toast("Nome atualizado, sem alterar os lançamentos.");
      },"Salvar nome");
  }

  async function exportExcel(){
    if(!cid()){toast("Selecione um controle.",true);return}
    try{
      const blob=await api(route("/invoices.xlsx"),"POST",{query:store.search},"blob");
      const url=URL.createObjectURL(blob);
      const a=document.createElement("a");
      a.href=url;a.download="notas_fiscais_recebimentos.xlsx";
      document.body.append(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
      toast("Excel gerado.");
    }catch(e){toast(e.message,true)}
  }
  const FISCAL="/central/api/recebimentos/fiscal/";
  async function fiscalRequest(path,options={}){
    const response=await fetch(FISCAL+path,{credentials:"same-origin",cache:"no-store",...options});
    if(!response.ok){
      const error=await response.json().catch(()=>({}));
      throw new Error(error.erro||"Não foi possível acessar o arquivo fiscal.");
    }
    return response;
  }
  function downloadFiscal(blob,name){
    const url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  async function fiscalInstall(){
    const response=await fiscalRequest("install",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
    downloadFiscal(await response.blob(),"Instalar-Central-Fiscal.zip");
    toast("Extraia o ZIP e execute Instalar.cmd uma única vez no Windows dos certificados.");
  }
  function fiscalArchive(mode="sync"){
    const isNote=mode==="note";
    const view=dialog(isNote?"Lançar por nota fiscal":"Sincronizar notas","",
      (isNote?'<div class="rx-workflow-file"><label class="rx-field"><span>Importar XML da NF-e</span><input type="file" id="rx-workflow-xml" accept=".xml,text/xml,application/xml"></label><button type="button" class="rx-button" data-action="restore-issuer">Recuperar emitente</button></div>':'')+
      '<section class="rx-fiscal-toolbar" aria-label="Sincronização fiscal"><div class="rx-fiscal-toolbar-label"><strong>Sincronização</strong><small id="rx-fiscal-connection">Verificando ponte Windows…</small></div>'+
      '<div class="rx-fiscal-sync-actions"><button type="button" class="rx-button" id="rx-fiscal-install">Instalar ponte Windows</button>'+
      '<button type="button" class="rx-button rx-button-primary" id="rx-fiscal-sync" disabled>Sincronizar todos os lotes</button>'+
      '<button type="button" class="rx-button" id="rx-fiscal-update">Atualizar situação</button></div></section>'+
      '<section id="rx-fiscal-run" class="rx-fiscal-run" aria-live="polite" hidden></section>'+
      '<section id="rx-fiscal-status" class="rx-fiscal-status" aria-live="polite">Carregando situação…</section>'+
      '<section class="rx-fiscal-search"><label class="rx-field" for="rx-fiscal-query"><span>Pesquisar NF-e no arquivo local</span>'+
      '<input type="search" id="rx-fiscal-query" placeholder="Número da NF-e, chave, fornecedor ou produto" autocomplete="off"></label>'+
      '<button type="button" class="rx-button" id="rx-fiscal-find">Pesquisar</button></section>'+
      '<div id="rx-fiscal-results" class="rx-fiscal-results"><p class="rx-fiscal-empty">Digite um número, chave ou fornecedor para localizar uma nota.</p></div>',null,"","fiscal");
    const query=view.body.querySelector("#rx-fiscal-query"),list=view.body.querySelector("#rx-fiscal-results");
    const info=view.body.querySelector("#rx-fiscal-status");
    const connection=view.body.querySelector("#rx-fiscal-connection"),runBox=view.body.querySelector("#rx-fiscal-run");
    const syncButton=view.body.querySelector("#rx-fiscal-sync"),installButton=view.body.querySelector("#rx-fiscal-install");
    if(isNote){
      view.mask.dataset.rxChooser="1";
      view.body.querySelector(".rx-fiscal-toolbar").hidden=true;
      info.hidden=true;runBox.hidden=true;
      const input=view.body.querySelector("#rx-workflow-xml");
      input.addEventListener("change",async()=>{
        const file=input.files?.[0];if(!file)return;
        const currentView=view.body;
        input.disabled=true;
        try{await window.NHReceivingImports.importXML({...ui,canImportXML:()=>!!cid()&&!!store.data&&!store.busy&&currentView.isConnected&&modal===view.mask},file)}
        catch(e){toast(e.message,true)}
        finally{if(input.isConnected){input.value="";input.disabled=false}}
      });
    }else{
      view.body.querySelector(".rx-fiscal-search").hidden=true;
      list.hidden=true;
    }
    let bridgeBusy=false,starting=false,lastRunVersion="";
    const refreshBridge=async()=>{
      const state=await (await fiscalRequest("bridge-status")).json();
      if(!connection.isConnected)return;
      const run=state.run,active=!!run&&["queued","running"].includes(run.state);
      bridgeBusy=active;
      connection.textContent=state.ready?"Ponte Windows conectada · sintaxe validada"+(state.device?.label?" · "+state.device.label:""):
        state.online?(state.device?.message||"Ponte Windows precisa de atualização."):"Ponte Windows desconectada";
      connection.classList.toggle("is-online",!!state.ready);
      syncButton.disabled=!state.ready||active||starting;
      installButton.disabled=active||starting;
      installButton.hidden=!!state.ready;
      installButton.textContent=state.device?"Atualizar ponte Windows":"Instalar ponte Windows";
      syncButton.textContent=active?"Sincronizando…":"Sincronizar todos os lotes";
      if(run){
        const labels={queued:"Aguardando ponte",running:"Sincronização em andamento",completed:"Todos os lotes disponíveis processados",partial:"Sincronização parcial",failed:"Sincronização interrompida",expired:"Pedido expirado",interrupted:"Ponte interrompida"};
        runBox.hidden=false;
        runBox.innerHTML='<strong>'+esc(labels[run.state]||run.state)+'</strong><small>'+esc(run.message||"")+'</small>'+
          '<small>'+esc(run.finished)+'/'+esc(run.total||"—")+' titulares · '+esc(run.documents)+' documentos recebidos</small>';
        const version=[run.id,run.state,run.documents,run.finished].join(":");
        if(version!==lastRunVersion){lastRunVersion=version;await update()}
      }else runBox.hidden=true;
    };
    const pollBridge=async()=>{
      if(!connection.isConnected)return;
      try{await refreshBridge()}catch(e){connection.textContent="Não foi possível verificar a conexão";connection.classList.remove("is-online");syncButton.disabled=true}
      if(connection.isConnected)setTimeout(pollBridge,3000);
    };

    let serial=0;
    const error=e=>toast(e.message,true);
    const update=async()=>{
      const st=await (await fiscalRequest("status")).json();
      if(!info.isConnected)return;
      const actors=st.actors||[],pending=st.pending||[];
      info.innerHTML='<div class="rx-fiscal-metrics">'+
        [['NF-e armazenadas',st.notes],['XMLs completos',st.complete],['Titulares cadastrados',actors.length]].map(([label,value])=>
          '<div class="rx-fiscal-metric"><small>'+esc(label)+'</small><strong>'+esc(value)+'</strong></div>').join("")+'</div>'+
        (actors.length?'<details class="rx-fiscal-actors"><summary>NSU e situação dos titulares</summary><div class="rx-fiscal-actor-list">'+actors.map(a=>
          '<div class="rx-fiscal-actor"><strong>'+esc(a.name||a.owner)+'</strong><small>NSU '+esc(a.nsu)+' · '+esc(a.last_status==null?"Aguardando consulta":"cStat "+a.last_status)+'</small></div>').join("")+'</div></details>':
          '<p class="rx-fiscal-hint">Nenhuma sincronização realizada. Use Sincronizar todos os lotes para iniciar.</p>')+
        (pending.length?'<p class="rx-fiscal-warning">Há lote ou consulta pendente. Recupere no Windows antes de novas consultas.</p>':'');
    };
    const showNote=async(note)=>{
      const params=new URLSearchParams({owner:note.owner,key:note.key44});
      const full=await (await fiscalRequest("detail?"+params)).json();
      if(!list.isConnected)return;
      const details=full.details||{},products=details.items||[];
      list.innerHTML='<div class="rx-preview"><article class="rx-preview-item"><strong>NF-e '+esc(full.number)+' · '+esc(full.issuer)+'</strong>'+
        '<small>Emitente: '+esc(full.issuer_id)+' · Emissão: '+esc(dateBr(full.issued))+' · Total: '+money(full.total)+'</small>'+
        '<small>Chave: '+esc(full.key44)+'</small><small>Titular consultado: '+esc(full.owner)+'</small>'+
        (details.recipient?'<small>Destinatário: '+esc(details.recipient)+' · '+esc(details.recipient_id)+'</small>':'')+
        '<small>'+esc(full.complete?"XML completo disponível":"Somente resumo disponibilizado pela SEFAZ; itens indisponíveis.")+'</small></article>'+
        products.map(p=>'<article class="rx-preview-item"><strong>'+esc(p.xProd)+'</strong><small>Código: '+esc(p.cProd)+' · NCM: '+esc(p.NCM)+' · CFOP: '+esc(p.CFOP)+'</small><small>'+esc(qty(p.qCom))+' '+esc(p.uCom)+' · Unitário: '+money(p.vUnCom)+' · Total: '+money(p.vProd)+'</small></article>').join("")+'</div>'+
        '<div class="rx-inline-actions"><button type="button" class="rx-button" id="rx-fiscal-back">Voltar à pesquisa</button>'+
        (full.complete?'<button type="button" class="rx-button" id="rx-fiscal-download">Baixar XML</button><button type="button" class="rx-button rx-button-primary" id="rx-fiscal-use">Conferir recebimento</button>':'')+'</div>';
      list.querySelector("#rx-fiscal-back").addEventListener("click",()=>find().catch(error));
      const xml=async()=>await (await fiscalRequest("xml?"+params)).blob();
      list.querySelector("#rx-fiscal-download")?.addEventListener("click",async()=>{
        try{downloadFiscal(await xml(),full.key44+".xml")}catch(e){error(e)}
      });
      list.querySelector("#rx-fiscal-use")?.addEventListener("click",async()=>{
        try{
          const file=new File([await xml()],full.key44+".xml",{type:"application/xml"});
          if(!list.isConnected)return;
          closeDialog();
          await window.NHReceivingImports.importXML(ui,file);
        }catch(e){error(e)}
      });
    };
    const find=async()=>{
      const current=++serial,q=query.value.trim();
      if(!q){list.textContent="Digite um número, chave, fornecedor ou produto.";return}
      list.textContent="Pesquisando na base local…";
      const data=await (await fiscalRequest("search?"+new URLSearchParams({q}))).json();
      if(current!==serial||!list.isConnected)return;
      if(!data.notes.length){list.textContent="Nenhuma NF-e encontrada no arquivo local.";return}
      list.innerHTML='<div class="rx-preview">'+data.notes.map((n,i)=>
        '<article class="rx-preview-item"><strong>NF-e '+esc(n.number)+' · '+esc(n.issuer)+'</strong>'+
        '<small>'+esc(dateBr(n.issued))+' · '+money(n.total)+' · '+esc(n.complete?"XML completo":"Resumo")+'</small>'+
        '<small>'+esc(n.key44)+'</small><button type="button" class="rx-button" data-fiscal-index="'+i+'">Ver dados</button></article>').join("")+'</div>';
      list.querySelectorAll("[data-fiscal-index]").forEach(btn=>btn.addEventListener("click",()=>showNote(data.notes[Number(btn.dataset.fiscalIndex)]).catch(error)));
    };
    view.body.querySelector("#rx-fiscal-find").addEventListener("click",()=>find().catch(error));
    query.addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();find().catch(error)}});
    installButton.addEventListener("click",async()=>{installButton.disabled=true;try{await fiscalInstall()}catch(err){error(err)}finally{installButton.disabled=false}});
    syncButton.addEventListener("click",async()=>{
      if(bridgeBusy||starting||syncButton.disabled)return;
      if(!window.confirm("Iniciar a distribuição real de NF-e dos titulares autorizados? Não utilize outro distribuidor em paralelo."))return;
      starting=true;syncButton.disabled=true;
      try{await fiscalRequest("start",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});toast("Pedido enviado à ponte Windows. Acompanhe o andamento aqui.")}
      catch(err){error(err)}
      finally{starting=false;await refreshBridge().catch(error)}
    });
    view.body.querySelector("#rx-fiscal-update").addEventListener("click",()=>Promise.all([update(),refreshBridge()]).catch(error));
    if(!isNote){update().catch(error);pollBridge()}
  }
  const workflowIcon=kind=>{
    const paths={
      manual:'<path d="M4 20l4-1L20 7l-4-4L4 15zM14 5l5 5"/>',
      note:'<path d="M14 2H5v20h14V7zM14 2v6h5M8 12h8M8 16h8"/>',
      product:'<path d="M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10"/>',
      order:'<rect x="5" y="4" width="14" height="18" rx="2"/><path d="M9 4V2h6v2M9 10h6M9 14h6M9 18h4"/>'
    };
    return '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+paths[kind]+'</svg>';
  };
  function workflowChoice(action,label,kind,detail="",primary=false){
    return '<button type="button" class="rx-workflow-choice'+(primary?' is-preferred':'')+'" data-action="'+action+'">'+
      '<span class="rx-workflow-symbol">'+workflowIcon(kind)+'</span>'+
      '<span class="rx-workflow-copy"><strong>'+esc(label)+'</strong>'+(detail?'<small>'+esc(detail)+'</small>':"")+'</span>'+
      '<svg class="rx-workflow-next" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>';
  }
  function openWorkflow(kind){
    const launch=kind==="launch";
    const content='<div class="rx-workflow-choices">'+
      (launch?workflowChoice("fiscal-note","Por nota fiscal","note","Importar XML ou localizar nota sincronizada",true)+workflowChoice("manual","Manual","manual","Preencher os dados do recebimento"):
        workflowChoice("new-item","Produto","product","Adicionar produto ao controle")+workflowChoice("register-order","Pedido","order","Importar ou preencher um pedido"))+'</div>';
    const view=dialog(launch?"Lançar recebimento":"Cadastrar","",content,null,"","chooser");
    view.mask.dataset.rxChooser="1";
  }
  function openOrderRegistration(){
    const view=dialog("Cadastrar pedido","",
      '<div class="rx-workflow-file"><label class="rx-field"><span>Importar pedido PDF</span><input type="file" id="rx-workflow-pdf" accept=".pdf,application/pdf" multiple></label></div>'+
      '<div class="rx-workflow-choices">'+workflowChoice("register-manual-order","Preencher manualmente","manual")+workflowChoice("import-json","Importar JSON","note")+'</div>',null,"","chooser");
    view.mask.dataset.rxChooser="1";
    const input=view.body.querySelector("#rx-workflow-pdf");
    input.addEventListener("change",async()=>{
      const files=Array.from(input.files||[]);if(!files.length)return;
      const currentView=view.body;input.disabled=true;
      try{await window.NHReceivingImports.importPDF({...ui,canImportXML:()=>!!cid()&&!!store.data&&!store.busy&&currentView.isConnected&&modal===view.mask},files)}
      catch(e){toast(e.message,true)}
      finally{if(input.isConnected){input.value="";input.disabled=false}}
    });
  }
  async function handleAction(button){
    const id=Number(button.dataset.id),action=button.dataset.action;
    if(action==="launch-menu")return openWorkflow("launch");
    if(action==="register-menu")return openWorkflow("register");
    if(action==="register-order")return openOrderRegistration();
    if(action==="register-manual-order")return openItem(null,"order");
    if(action==="fiscal-note")return fiscalArchive("note");
    if(action==="fiscal-archive")return fiscalArchive("sync");
    if(action==="new-item")return openItem(null);
    if(action==="edit-item")return openItem(items().find(x=>x.id===id));
    if(action==="receive")return openReceipt(items().find(x=>x.id===id));
    if(action==="edit-receipt"){
      const receipt=receipts().find(x=>x.id===id);
      return openReceipt(items().find(x=>x.id===receipt?.item_id),receipt);
    }
    if(action==="assign")return openAssign(store.pending.find(x=>x.id===id));
    if(action==="create-control")return openControlCreation();
    if(action==="manual")return openManualInvoice();
    if(action==="import-json")return window.NHReceivingImports.openJSON(ui);
    if(action==="restore-issuer")return window.NHReceivingImports.restoreIssuer(ui);
    if(action==="quick-summary")return quickSummary();
    if(action==="rename-control")return renameControl();
    if(action==="gfarm")return sendGFARM(id);
    if(action==="export")return exportExcel();
    if(action==="xml")return window.NHReceivingImports.openXML(ui);
    if(action==="pdf")return window.NHReceivingImports.openPDF(ui);
  }
  const canImportXML=()=>!!cid()&&!!store.data&&!store.busy&&!modal;
  const ui={api,toast,dialog,closeDialog,refresh,cid,route,items,receipts,esc,qty,dec,field,select,today,setBusy,canImportXML};
  // A tela inteira aceita pedidos PDF ou NF-e XML, sem gravar no arraste.
  // Evita que o navegador abra o arquivo e abandone o aplicativo.
  const fileDrag=e=>Array.from(e.dataTransfer?.types||[]).includes("Files");
  const dragHint=$("#rx-xml-drop");
  let dragDepth=0;
  function hideDrop(){dragDepth=0;dragHint.hidden=true;}
  document.addEventListener("dragenter",e=>{
    if(!fileDrag(e))return;
    e.preventDefault();dragDepth++;
    if(canImportXML())dragHint.hidden=false;
  });
  document.addEventListener("dragover",e=>{
    if(!fileDrag(e))return;
    e.preventDefault();
    e.dataTransfer.dropEffect=canImportXML()?"copy":"none";
    if(canImportXML())dragHint.hidden=false;
  });
  document.addEventListener("dragleave",e=>{
    if(!fileDrag(e))return;
    dragDepth=Math.max(0,dragDepth-1);
    if(!dragDepth)hideDrop();
  });
  document.addEventListener("drop",e=>{
    const files=Array.from(e.dataTransfer?.files||[]);
    if(!files.length&&!fileDrag(e))return;
    e.preventDefault();hideDrop();
    if(!files.length)return;
    if(!canImportXML())return toast("Aguarde o carregamento ou feche a janela aberta.",true);
    const allPDF=files.every(f=>/\.pdf$/i.test(f.name||""));
    const allXML=files.every(f=>/\.xml$/i.test(f.name||""));
    let task;
    if(allPDF){
      task=window.NHReceivingImports.importPDF(ui,files);
    }else if(allXML){
      if(files.length!==1)return toast("Solte um XML de NF-e por vez.",true);
      task=window.NHReceivingImports.importXML(ui,files[0]);
    }else{
      return toast("Solte somente PDFs de pedido ou um XML de NF-e. Não misture os formatos.",true);
    }
    if(task?.catch)task.catch(err=>toast(err.message,true));
  });
  document.addEventListener("dragend",hideDrop);
  document.addEventListener("change",e=>{
    if(!store.checkingNotes||store.tab!=="notas"||!e.target.matches("[data-note-check]"))return;
    const key=e.target.dataset.noteCheck;
    const marked=e.target.checked;
    if(marked)store.checkedNotes.add(key);else store.checkedNotes.delete(key);
    refreshNoteChecks();
    // Retomar a busca sem apagar o texto nem alterar o filtro atual.
    if(marked)noteReviewSearch();
  });
  document.addEventListener("click",e=>{
    if(e.target.closest("[data-note-review-toggle]")){
      if(modal||store.busy||store.tab!=="notas")return;
      if(store.checkingNotes)resetNoteCheck();else store.checkingNotes=true;
      render();if(store.checkingNotes)noteReviewSearch();return;
    }
    if(e.target.closest("[data-note-review-clear]")){
      if(modal||store.busy||!store.checkingNotes)return;
      store.checkedNotes.clear();refreshNoteChecks();return;
    }
    const filter=e.target.closest("[data-order-filter]");
    if(filter){openOrderFilter(filter);return}
    const reset=e.target.closest("[data-order-reset]");
    if(reset){(reset.dataset.filterTable==="notes"?store.notesView:orderView(reset.dataset.orderReset)).filters.clear();render();return}
    if(orderPopup&&(!orderPopup.contains(e.target)||e.target.closest("[data-action]")))closeOrderPopup();
    const menuToggle=e.target.closest("[data-rx-menu]");
    if(menuToggle){toggleActionMenu(menuToggle);return}
    if(!e.target.closest(".rx-action-menu")||e.target.closest("[data-action]"))closeActionMenus();
    const group=e.target.closest("[data-group]");
    if(group){
      const key=group.dataset.group;
      toggleSupplier(key);
      render();return;
    }
    const tab=e.target.closest("[data-tab]");
    if(tab){if(store.tab==="notas"&&tab.dataset.tab!=="notas")resetNoteCheck();store.tab=tab.dataset.tab;render();return}
    const action=e.target.closest("[data-action]");
    if(action){
      if(action.disabled||store.busy)return;
      try{
        const task=handleAction(action);
        if(task && typeof task.catch==="function")task.catch(e=>toast(e.message,true));
      }catch(e){toast(e.message,true)}
    }
  });
  $("#rx-search").addEventListener("input",e=>{
    if(normal(store.search)!==normal(e.target.value))store.searchCollapsed.clear();
    store.search=e.target.value;
    if(!store.data)return;
    const renderSoon=typeof requestAnimationFrame==="function"?requestAnimationFrame:fn=>fn();
    if(store.searchFrame)return;
    store.searchFrame=renderSoon(()=>{store.searchFrame=null;render()});
  });
  $("#rx-control").addEventListener("change",e=>{
    store.expanded.clear();store.searchCollapsed.clear();store.orderViews.clear();store.notesView={sort:null,filters:new Map()};resetNoteCheck();
    store.controlId=Number(e.target.value);loadAll(store.controlId);
  });
  $("#rx-refresh").addEventListener("click",()=>loadAll(cid()));
  document.addEventListener("dblclick",e=>{
    const row=e.target.closest("[data-order-row],[data-receipt-row]");
    if(row&&!e.target.closest("button,input,a,select")){
      e.preventDefault();
      if(row.hasAttribute("data-receipt-row"))openReceiptActions(row,e.clientX,e.clientY);
      else openOrderActions(row,e.clientX,e.clientY);
    }
  });
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape"){
      if(modal)closeDialog();else if(orderPopup)closeOrderPopup(true);else closeActionMenus(true);
    }else if(e.key==="Enter"&&e.target.matches("[data-order-row],[data-receipt-row]")){
      e.preventDefault();const r=e.target.getBoundingClientRect();
      if(e.target.hasAttribute("data-receipt-row"))openReceiptActions(e.target,r.left+20,r.top+10);
      else openOrderActions(e.target,r.left+20,r.top+10);
    }
  });
  window.addEventListener("resize",()=>closeOrderPopup());
  document.addEventListener("scroll",e=>{if(orderPopup&&!orderPopup.contains(e.target))closeOrderPopup()},true);
  loadAll();
})();
