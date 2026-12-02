"use strict";
/* Central / Funcionários: saldos em aberto e histórico de pagamentos separado.
 * Sem vínculos manuais nesta tela. Gerenciamento de Pix separado.
 * A consulta lê os motores originais e nunca cria descontos/pagamentos.
 */
(() => {
  if (!location.pathname.startsWith("/central/modules/funcionarios")) return;
  const $=id=>document.getElementById(id);
  const state={data:null,cards:new Map(),openId:null,loading:false,
    filters:{q:"",status:"active"}};
  const fmt=new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"});
  const number=value=>{
    const n=Number(value);
    return Number.isFinite(n)&&n>0?n:0;
  };
  const br=value=>fmt.format(number(value));
  const norm=value=>String(value||"").normalize("NFD")
    .replace(/[\u0300-\u036f]/g,"").toLocaleLowerCase("pt-BR").trim();
  // Padronização apenas visual, sem mudar nomes, IDs ou vínculos no banco.
  const displayName=value=>String(value||"").trim().toLocaleUpperCase("pt-BR");
  const nameCollator=new Intl.Collator("pt-BR",{sensitivity:"base"});
  const alphabetical=(a,b)=>nameCollator.compare(displayName(a.nome),displayName(b.nome))||Number(a.id)-Number(b.id);
  function e(tag,cls,text){
    const element=document.createElement(tag);
    if(cls)element.className=cls;
    if(text!==undefined)element.textContent=String(text);
    return element;
  }
  // Ícones vetoriais consistentes, sem depender de caracteres ou fontes.
  function staffIcon(name){
    const paths={
      settings:['M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7','M8.94 4.61L10.20 4.21L10.22 1.91L13.78 1.91L13.80 4.21L15.06 4.61L16.24 5.22L17.88 3.60L20.40 6.12L18.78 7.76L19.39 8.94L19.79 10.20L22.09 10.22L22.09 13.78L19.79 13.80L19.39 15.06L18.78 16.24L20.40 17.88L17.88 20.40L16.24 18.78L15.06 19.39L13.80 19.79L13.78 22.09L10.22 22.09L10.20 19.79L8.94 19.39L7.76 18.78L6.12 20.40L3.60 17.88L5.22 16.24L4.61 15.06L4.21 13.80L1.91 13.78L1.91 10.22L4.21 10.20L4.61 8.94L5.22 7.76L3.60 6.12L6.12 3.60L7.76 5.22Z'],
      chevron:['m6 9 6 6 6-6'],
      clock:['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18','M12 7v5l3 2'],
      partial:['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18','M12 3v9h9'],
      sent:['m5 12 4 4L19 6'],
      paid:['m3 12 4 4L17 6','m12 15 2 2 7-7'],
      resend:['M20 7v6h-6','M20 13a8 8 0 1 0-2 5.3'],
      send:['M22 2 9 15','m22 2-7 20-6-7-7-6z'],
      plus:['M12 5v14M5 12h14'],
      wallet:['M20 8V5H5a2 2 0 0 0 0 4h15a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a3 3 0 0 1-3-3V7','M22 13h-5a2 2 0 0 0 0 4h5'],
      file:['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z','M14 2v6h6','M8 13h8M8 17h5'],
      copy:['M8 8h12v13H8z','M16 8V3H3v13h5'],
      download:['M12 3v12m-5-5 5 5 5-5','M4 17v4h16v-4'],
      share:['M12 16V3m-5 5 5-5 5 5','M5 12H3v9h18v-9h-2'],
      close:['m6 6 12 12M18 6 6 18']
    };
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.classList.add("nhf-icon");svg.setAttribute("viewBox","0 0 24 24");
    svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");
    svg.setAttribute("stroke-width","1.7");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");svg.setAttribute("aria-hidden","true");
    const selected=paths[name]||paths.file;
    for(const d of selected){const p=document.createElementNS(svg.namespaceURI,"path");p.setAttribute("d",d);svg.append(p);}
    return svg;
  }
  function iconButton(name,label,fn,cls="nhf-icon-action"){
    const b=e("button",cls);b.type="button";b.title=label;b.setAttribute("aria-label",label);
    b.append(staffIcon(name));b.addEventListener("click",fn);return b;
  }
  function setText(id,value){$(id).textContent=String(value??"—")}
  function initials(name){
    const words=String(name||"").trim().split(/\s+/);
    return ((words[0]||"?")[0]+(words.length>1?words[words.length-1][0]:"")).toUpperCase();
  }
  function safeDate(value){
    const match=String(value||"").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return match?match[3]+"/"+match[2]+"/"+match[1]:"—";
  }
  function monthLabel(value){
    const match=String(value||"").match(/^(\d{4})-(\d{2})$/);
    return match?match[2]+"/"+match[1]:"—";
  }
  const scheduledOrder=(a,b)=>String(a.competencia||a.due_month||"9999-99").localeCompare(String(b.competencia||b.due_month||"9999-99"))||Number(a.id)-Number(b.id);
  function openAmounts(person){
    // Não incluir contas, holerites ou vales quitados nos saldos em aberto.
    // Os descontos reservados já estão no líquido do holerite e não
    // podem ser somados novamente a "Vales a descontar".
    const holerites=(person.holerites||[]).filter(a=>!a.paga&&number(a.valor)>0);
    const contas=(person.outras_contas||[]).filter(a=>!a.paga&&number(a.valor)>0);
    const vales=(person.parcelas||[]).filter(v=>number(v.saldo_a_descontar)>0).sort(scheduledOrder);
    const pagar=[...holerites,...contas].reduce((s,a)=>s+number(a.valor),0);
    const descontar=vales.reduce((s,v)=>s+number(v.saldo_a_descontar),0);
    return {holerites,contas,vales,pagar,descontar};
  }
  function rows(person){
    const open=openAmounts(person),result=[];
    for(const h of open.holerites){
      result.push({tipo:"Holerite",descricao:"Holerite · "+monthLabel(h.competencia),
        referencia:"Venc. "+safeDate(h.vencimento)+(h.enviado?" · Enviado para pagamento":""),valor:number(h.valor),
        order:h.vencimento||h.competencia||""});
    }
    for(const a of open.contas){
      result.push({tipo:"Conta",descricao:a.documento||a.referencia||a.fornecedor||"Conta do funcionário",
        referencia:"Venc. "+safeDate(a.vencimento)+(a.enviado?" · Enviado para pagamento":""),valor:number(a.valor),
        order:a.vencimento||""});
    }
    for(const v of open.vales){
      result.push({tipo:"Vale",descricao:v.titulo||"Vale do funcionário",
        referencia:"Parcela "+v.parcela+" · "+monthLabel(v.competencia),
        valor:number(v.saldo_a_descontar),order:v.competencia||""});
    }
    const priority={Holerite:0,Conta:1,Vale:2};
    result.sort((a,b)=>priority[a.tipo]-priority[b.tipo]||a.order.localeCompare(b.order));
    return result;
  }
  function makeTable(person){
    const data=rows(person);
    const section=e("section","nhf-detail-section nhf-open-only");
    const head=e("div","nhf-detail-heading");
    head.append(e("strong","","Valores em aberto"),
      e("span","nhf-section-count",data.length+" lançamento(s)"));
    section.append(head);
    if(!data.length){
      section.append(e("p","nhf-muted","Nenhum valor em aberto para este funcionário."));
      return section;
    }
    const table=e("table","nhf-open-table"),thead=e("thead"),heading=e("tr");
    for(const title of ["Tipo","Descrição","Competência / vencimento","Valor"]){
      heading.append(e("th","",title));
    }
    thead.append(heading);table.append(thead);
    const body=e("tbody");
    for(const item of data){
      const tr=e("tr",item.tipo==="Holerite"?"nhf-row-credit":item.tipo==="Vale"?"nhf-row-deduction":"");
      tr.append(e("td","nhf-type",item.tipo),
        e("td","",item.descricao),
        e("td","nhf-reference",item.referencia),
        e("td","nhf-value",br(item.valor)));
      body.append(tr);
    }
    table.append(body);section.append(table);
    return section;
  }
  function paidRows(person){
    const result=[];
    for(const [tipo,accounts] of [["Holerite",person.holerites||[]],["Conta",person.outras_contas||[]]]){
      for(const a of accounts){
        if(!a.paga)continue;
        result.push({tipo,descricao:tipo==="Holerite"?"Holerite · "+monthLabel(a.competencia):
          a.documento||a.referencia||a.fornecedor||"Conta do funcionário",
          data:a.data_pagamento||"",valor:number(a.valor),id:a.id});
      }
    }
    return result.sort((a,b)=>b.data.localeCompare(a.data)||Number(b.id)-Number(a.id));
  }
  function receiptDialog(person,initial=null){
    const {dialog,body}=valeDialog("Enviar comprovante — "+displayName(person.nome));
    const payments=paidRows(person);
    const choose=e("select",""),status=e("p","nhf-muted"),message=e("textarea","nhf-payment-message");
    choose.setAttribute("aria-label","Pagamento realizado");
    message.rows=12;message.hidden=true;
    for(const p of payments){
      const option=e("option","",safeDate(p.data)+" · "+p.descricao+" · "+br(p.valor));
      option.value=String(p.id);choose.append(option);
    }
    if(initial)choose.value=String(initial);
    const controls=e("div","nhf-vale-actions");
    let file=null,serial=0;
    async function request(path,aid){
      return fetch("/central/api/funcionarios/comprovante"+path,{
        method:"POST",credentials:"same-origin",cache:"no-store",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({funcionario_id:person.id,conta_id:Number(aid)})
      });
    }
    const share=valeButton("Enviar mensagem + comprovante",async()=>{
      if(!file)return;
      const payload={files:[file],text:message.value};
      try{
        if(!navigator.share||!navigator.canShare?.(payload)){
          status.textContent="O navegador não permite compartilhar o PDF e a mensagem juntos neste dispositivo.";return;
        }
        await navigator.share(payload);
        status.textContent="Compartilhamento entregue ao dispositivo. Confira o PDF e a mensagem no WhatsApp antes de enviar.";
      }catch(err){if(err.name!=="AbortError")status.textContent="Não foi possível compartilhar. Tente novamente ou abra o PDF.";}
    },"nhf-btn");
    const open=valeButton("Abrir PDF",()=>{
      if(!file)return;
      const url=URL.createObjectURL(file),a=e("a","");
      a.href=url;a.target="_blank";a.rel="noopener noreferrer";
      document.body.append(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),60000);
    });
    const buttons=[share,open];
    function disable(){for(const b of buttons)b.disabled=true;}
    async function load(){
      const run=++serial,aid=choose.value;
      file=null;disable();message.hidden=true;message.value="";
      if(!aid){status.textContent="Nenhum pagamento registrado.";return;}
      status.textContent="Conferindo pagamento e comprovante…";
      try{
        let response=await request("",aid),result=await response.json().catch(()=>({}));
        if(!response.ok||!result.ok)throw new Error(result.erro||"Não foi possível conferir o pagamento.");
        if(run!==serial||!dialog.isConnected)return;
        message.value=result.message;message.hidden=false;
        status.textContent=(result.ids.length>1?"Pagamento composto: "+result.ids.length+" contas. ":"")+(result.warning||"Carregando PDF completo…");
        response=await request("/pdf",aid);
        if(!response.ok){
          const failure=await response.json().catch(()=>({}));
          throw new Error(failure.erro||"Comprovante indisponível.");
        }
        const blob=await response.blob();
        if(blob.type!=="application/pdf"||blob.size<5)throw new Error("PDF inválido.");
        if(run!==serial||!dialog.isConnected)return;
        const name=displayName(person.nome).replace(/[<>:"/\\|?*\x00-\x1f]/g," ").slice(0,100);
        file=new File([blob],"Comprovante - "+name+" - "+result.date+".pdf",{type:"application/pdf"});
        open.disabled=false;
        let native=false;try{native=!!(navigator.share&&navigator.canShare?.({files:[file],text:message.value}));}catch{}
        share.disabled=!native;
        status.textContent=(result.ids.length>1?"Pagamento composto: "+result.ids.length+" contas. ":"")+
          (result.warning?result.warning+" ":"")+
          (native?"Confira a mensagem e compartilhe o PDF.":"Compartilhamento direto indisponível neste navegador. O PDF pode ser aberto normalmente.");
      }catch(err){
        if(run!==serial||!dialog.isConnected)return;
        status.textContent=err.message;disable();
      }
    }
    controls.append(share,open);
    body.append(e("strong","","Selecione o pagamento"),choose,status,message,controls);
    choose.addEventListener("change",load);dialog.addEventListener("close",()=>{serial++;file=null;});
    disable();load();
  }
  function makeHistory(person){
    const data=paidRows(person);
    const section=e("section","nhf-detail-section nhf-open-only");
    const head=e("div","nhf-detail-heading");
    head.append(e("strong","","Histórico de pagamentos"),
      e("span","nhf-section-count",data.length+" lançamento(s) quitado(s)"));
    section.append(head);
    if(!data.length){
      section.append(e("p","nhf-muted","Nenhum pagamento registrado para este funcionário."));
      return section;
    }
    const table=e("table","nhf-open-table nhf-paid-table"),thead=e("thead"),heading=e("tr");
    for(const title of ["Tipo","Descrição","Data do pagamento","Valor quitado","Envio"]){
      heading.append(e("th","",title));
    }
    thead.append(heading);table.append(thead);
    const body=e("tbody");
    for(const item of data){
      const tr=e("tr",item.tipo==="Holerite"?"nhf-row-credit":item.tipo==="Vale"?"nhf-row-deduction":"");
      tr.append(e("td","nhf-type",item.tipo),e("td","",item.descricao),
        e("td","nhf-reference",safeDate(item.data)),e("td","nhf-value",br(item.valor)));
      const action=e("td","nhf-receipt-cell");action.append(iconButton("send","Enviar comprovante",()=>receiptDialog(person,item.id)));tr.append(action);
      body.append(tr);
    }
    table.append(body);section.append(table);
    return section;
  }
  // Operações no mesmo motor original, sem uma segunda carteira de vales.
  let valeBusy=false;
  async function valeApi(payload,id){
    const response=await fetch("/central/api/funcionarios/vales"+(payload?"":"?funcionario_id="+encodeURIComponent(id)),{
      method:payload?"POST":"GET",credentials:"same-origin",cache:"no-store",
      headers:{"Accept":"application/json","Content-Type":"application/json"},
      ...(payload?{body:JSON.stringify(payload)}:{})
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok||!data.ok)throw new Error(data.erro||"Não foi possível operar os vales.");
    return data;
  }
  const currentMonth=()=>new Date().toLocaleDateString("sv-SE",{year:"numeric",month:"2-digit",timeZone:"America/Sao_Paulo"});
  const moneyInput=value=>{
    let raw=String(value??"").trim().replace(/\s/g,"");
    if(raw.includes(","))raw=raw.replace(/\./g,"").replace(",",".");
    if(!/^\d+(?:\.\d{1,2})?$/.test(raw)||Number(raw)<=0||Number(raw)>1e9)throw new Error("Informe um valor positivo com até duas casas decimais.");
    return Number(raw).toFixed(2);
  };
  function valeButton(label,fn,cls="nhf-mini"){
    const b=e("button",cls);b.type="button";b.addEventListener("click",fn);
    const icons={"Enviar comprovante":"send","+ Adicionar vale":"plus","Adicionar vale":"plus","Reenviar para pagamento":"resend","Gerar pagamento":"wallet","Confirmar pagamento":"sent","Copiar mensagem":"copy","Compartilhar PDF + mensagem":"share","Enviar mensagem + comprovante":"send","Abrir PDF":"file","Baixar PDF":"download","Abrir WhatsApp":"send","Fechar":"close"};
    if(icons[label])b.append(staffIcon(icons[label]));
    b.append(document.createTextNode(label));return b;
  }
  function valeDialog(title){
    const old=$("nhfValeDialog");if(old){old.close();old.remove();}
    const dialog=e("dialog","nhf-vale-dialog");dialog.id="nhfValeDialog";
    const head=e("div","nhf-detail-heading"),body=e("div","nhf-vale-body");
    head.append(e("strong","",title),valeButton("Fechar",()=>{if(!valeBusy)dialog.close();}));
    dialog.append(head,body);document.body.append(dialog);
    dialog.addEventListener("cancel",event=>{if(valeBusy)event.preventDefault();});
    dialog.addEventListener("close",()=>dialog.remove());
    dialog.showModal();return {dialog,body};
  }
  function field(form,label,name,type="text",value="",required=true){
    const wrap=e("label","nhf-vale-field"),input=e("input","");
    input.name=name;input.type=type;input.value=String(value??"");input.required=required;
    if(type==="text"&&(name==="amount"||name==="each"))input.inputMode="decimal";
    wrap.append(e("span","",label),input);form.append(wrap);return input;
  }
  function planEditor(form,principal,initial){
    const box=e("div","nhf-vale-plan");form.append(box);
    const plan=initial.map(p=>({...p}));
    function paint(){
      box.replaceChildren();
      for(const [idx,p] of plan.entries()){
        const line=e("div","nhf-vale-plan-row");
        const m=e("input",""),v=e("input","");m.type="month";m.required=true;m.value=p.month;v.type="text";v.required=true;v.inputMode="decimal";v.value=p.amount;
        m.addEventListener("input",()=>p.month=m.value);v.addEventListener("input",()=>p.amount=v.value);
        line.append(e("span","",String(idx+1)),m,v,valeButton("−",()=>{if(plan.length>1){plan.splice(idx,1);paint();}}));
        box.append(line);
      }
      box.append(valeButton("+ Parcela",()=>{if(plan.length<120){plan.push({month:nextMonth(plan.at(-1).month),amount:""});paint();}}));
    }
    paint();
    return ()=>{const rows=plan.map(p=>({month:p.month,amount:moneyInput(p.amount)}));
      if(rows.reduce((n,p)=>n+Math.round(Number(p.amount)*100),0)!==Math.round(Number(principal)*100))throw new Error("A soma das parcelas precisa ser igual ao valor do vale.");
      return rows;};
  }
  function nextMonth(month,step=1){
    const [y,m]=month.split("-").map(Number),index=y*12+m-1+step;
    return String(Math.floor(index/12)).padStart(4,"0")+"-"+String(index%12+1).padStart(2,"0");
  }
  function splitPlan(amount,month,count){
    const cents=Math.round(Number(amount)*100),base=Math.floor(cents/count),rest=cents%count;
    if(!Number.isInteger(count)||count<1||count>120||base<1)throw new Error("Quantidade de parcelas inválida.");
    return Array.from({length:count},(_,i)=>({month:nextMonth(month,i),amount:((base+(i<rest?1:0))/100).toFixed(2)}));
  }
  async function saveVale(dialog,payload,button){
    if(valeBusy)return;
    valeBusy=true;button.disabled=true;
    try{
      const result=await valeApi(payload);
      dialog.close();
      state.filters.q="";$("search").value="";
      state.filters.status="all";$("statusFilter").value="all";
      state.openId=result.funcionario_id;
      pixFeedback("Vale atualizado com sucesso.");
      await refresh();
    }catch(err){
      let feedback=dialog.querySelector(".nhf-vale-error");
      if(!feedback){feedback=e("p","nhf-failed nhf-vale-error");dialog.querySelector(".nhf-vale-body").append(feedback);}
      feedback.textContent=err.message;
    }
    finally{valeBusy=false;button.disabled=false;}
  }
  function addVale(preselected){
    if(!state.data)return pixFeedback("Carregue os funcionários primeiro.",true);
    const {dialog,body}=valeDialog("Adicionar vale");
    const form=e("form","nhf-vale-form");body.append(form);
    const select=e("select",""),wrap=e("label","nhf-vale-field");
    select.required=true;select.name="funcionario_id";
    const none=e("option","","Selecione o funcionário");none.value="";select.append(none);
    for(const person of state.data.funcionarios.filter(p=>p.ativo!==false).slice().sort(alphabetical)){
      const opt=e("option","",displayName(person.nome));opt.value=String(person.id);select.append(opt);
    }
    if(preselected)select.value=String(preselected);
    wrap.append(e("span","","Funcionário"),select);form.append(wrap);
    const title=field(form,"Título do vale","title","text","Vale");
    title.maxLength=160;
    const desc=field(form,"Observação (opcional)","description","text","",false);desc.maxLength=500;
    const amount=field(form,"Valor (R$)","amount"),first=field(form,"Primeiro desconto","first_month","month",currentMonth());
    const count=field(form,"Número de parcelas","count","number","1");count.min="1";count.max="120";count.step="1";
    const preview=e("div","nhf-vale-plan-preview"),generate=valeButton("Conferir / ajustar parcelas",()=>{
      try{preview.replaceChildren();const principal=moneyInput(amount.value);
        form._plan=planEditor(preview,principal,splitPlan(principal,first.value,Number(count.value)));
      }catch(err){pixFeedback(err.message,true);}
    });
    const reset=()=>{preview.replaceChildren();form._plan=null;};
    for(const input of [amount,first,count])input.addEventListener("input",reset);
    form.append(generate,preview);
    const save=e("button","nhf-btn","Salvar vale");save.type="submit";form.append(save);
    form.addEventListener("submit",event=>{
      event.preventDefault();
      try{
        const principal=moneyInput(amount.value),n=Number(count.value);
        const payload={action:"add",funcionario_id:Number(select.value),title:title.value,description:desc.value,amount:principal,first_month:first.value,count:n};
        if(form._plan)payload.installments=form._plan();
        else splitPlan(principal,first.value,n);
        saveVale(dialog,payload,save);
      }catch(err){pixFeedback(err.message,true);}
    });
  }
  function registerValeEmployee(){
    const {dialog,body}=valeDialog("Cadastrar funcionário para vales"),form=e("form","nhf-vale-form");body.append(form);
    const name=field(form,"Nome completo","name");name.maxLength=160;
    const save=e("button","nhf-btn","Cadastrar");save.type="submit";form.append(save);
    form.addEventListener("submit",event=>{event.preventDefault();saveVale(dialog,{action:"register",name:name.value},save);});
  }
  async function confirmVale(message){
    return window.NHConfirm?.ask?await window.NHConfirm.ask(message,"Confirmar operação"):window.confirm(message);
  }
  async function manageVales(person){
    const {dialog,body}=valeDialog("Vales · "+displayName(person.nome));
    body.append(e("p","nhf-muted","Consultando lançamentos…"));
    try{
      const data=await valeApi(null,person.id);if(!dialog.open)return;
      body.replaceChildren(valeButton("+ Adicionar vale",()=>addVale(person.id),"nhf-btn"));
      const mutate=async(payload,b,message)=>{
        if(message&&!(await confirmVale(message)))return;
        saveVale(dialog,{funcionario_id:person.id,...payload},b);
      };
      function editForm(action,record,title,build){
        const next=valeDialog(title),form=e("form","nhf-vale-form");next.body.append(form);
        const get=build(form);const save=e("button","nhf-btn","Salvar");save.type="submit";form.append(save);
        form.addEventListener("submit",event=>{event.preventDefault();try{
          saveVale(next.dialog,{action,id:record.id,funcionario_id:person.id,...get()},save);
        }catch(err){pixFeedback(err.message,true);}});
      }
      if(person.reservas_antigas?.length){
        const section=e("section","nhf-vale-record");
        section.append(e("strong","","Descontos antigos no cadastro do holerite"),e("p","","Libere essas reservas para escolher os descontos somente ao gerar o pagamento."));
        const release=valeButton("Liberar reservas antigas",async()=>{
          if(valeBusy)return;
          if(!await confirmVale("Restaurar o valor integral dos holerites e liberar os vales? Se algum já foi enviado, confirme que NÃO foi pago e que o pedido anterior de pagamento será cancelado."))return;
          valeBusy=true;release.disabled=true;
          try{
            const result=await paymentApi(person,"release_legacy",{confirm_unsent_payment:true});
            await refresh();dialog.close();
            pixFeedback(result.restored.length+" holerite(s) restaurado(s). "+(result.skipped.length?result.skipped.length+" pendente(s) de revisão: "+result.skipped.map(x=>x.reason).join("; "):"Vales liberados para seleção."),!!result.skipped.length);
          }catch(err){pixFeedback(err.message,true);}
          finally{valeBusy=false;release.disabled=false;}
        },"nhf-btn");
        section.append(release);body.append(section);
      }
      if(!data.cadastros.length)body.append(e("p","nhf-muted","Nenhum vale cadastrado. Adicione o primeiro."));
      for(const record of data.cadastros){
        const status=e("div","nhf-vale-actions");
        status.append(e("strong","",record.active?"Cadastro ativo":"Cadastro arquivado"),
          valeButton(record.active?"Arquivar cadastro":"Reativar cadastro",event=>mutate({action:"active",id:record.id,active:!record.active},event.currentTarget,"Alterar status deste cadastro de vales?")));
        body.append(status);
        for(const debt of record.debts){
          const section=e("section","nhf-vale-record");
          section.append(e("strong","",debt.title||"Vale"),e("p","nhf-muted",safeDate(debt.created_at)+" · Valor "+br(debt.amount)+" · Descontado "+br(debt.paid)+" · Saldo "+br(debt.remaining)));
          if(debt.description)section.append(e("p","",debt.description));
          const actions=e("div","nhf-vale-actions");
          actions.append(valeButton("Editar descrição",()=>editForm("edit",debt,"Editar vale",form=>{
            const t=field(form,"Título","title","text",debt.title),d=field(form,"Observação","description","text",debt.description,false);
            return ()=>({title:t.value,description:d.value});
          })));
          const reserved=debt.installments.some(i=>number(i.reservado)>0);
          if(!reserved&&!number(debt.paid)){
            actions.append(valeButton("Ajustar parcelas",()=>editForm("plan",debt,"Ajustar parcelas",form=>{
              const read=planEditor(form,debt.amount,debt.installments.map(i=>({month:i.due_month,amount:i.amount})));
              return ()=>({installments:read()});
            })));
            actions.append(valeButton("Excluir vale",event=>mutate({action:"delete",id:debt.id},event.currentTarget,"Excluir este vale sem descontos registrados?")));
          }
          if(!reserved&&number(debt.remaining))actions.append(valeButton("Quitar vale",()=>editForm("settle",debt,"Quitar vale",form=>{
            const m=field(form,"Competência da quitação","month","month",currentMonth());return ()=>({month:m.value});
          })));
          section.append(actions);
          for(const i of debt.installments.slice().sort(scheduledOrder)){
            const line=e("div","nhf-vale-installment");
            const available=Math.max(0,number(i.remaining)-number(i.reservado));
            line.append(e("span","","Parcela "+i.installment_number+" · "+monthLabel(i.due_month)+" · "+br(i.amount)+" · Saldo "+br(i.remaining)+(number(i.reservado)?" · Reservado "+br(i.reservado):"")));
            if(available>0)line.append(valeButton("Registrar desconto",()=>editForm("payment",i,"Registrar desconto",form=>{
              const a=field(form,"Valor do desconto","amount","text",available.toFixed(2)),m=field(form,"Competência","month","month",currentMonth()),n=field(form,"Observação","notes","text","",false);
              return ()=>({amount:moneyInput(a.value),month:m.value,notes:n.value});
            })));
            section.append(line);
          }
          body.append(section);
        }
        if(record.payments.length){
          const history=e("section","nhf-vale-record");history.append(e("strong","","Histórico de descontos"));
          for(const p of record.payments){
            const line=e("div","nhf-vale-installment");line.append(e("span","",p.title+" · "+monthLabel(p.payment_month)+" · "+br(p.amount)+(p.notes?" · "+p.notes:"")));
            if(!p.protegido)line.append(valeButton("Estornar",event=>mutate({action:"undo",id:p.id},event.currentTarget,"Estornar este desconto?")));
            history.append(line);
          }body.append(history);
        }
      }
    }catch(err){body.replaceChildren(e("p","nhf-failed",err.message));}
  }
  async function paymentApi(person,action,details={}){
    const res=await fetch("/central/api/funcionarios/pagamento",{
      method:"POST",credentials:"same-origin",cache:"no-store",
      headers:{"Content-Type":"application/json","Accept":"application/json"},
      body:JSON.stringify({funcionario_id:person.id,action,...details})
    });
    const data=await res.json().catch(()=>({}));
    if(!res.ok||!data.ok)throw new Error(data.erro||"Não foi possível confirmar a operação. Atualize antes de repetir.");
    return data;
  }
  function paymentDate(){
    return new Date().toLocaleDateString("sv-SE",{timeZone:"America/Sao_Paulo"});
  }
  function paymentDialog(person,confirming=false){
    const {dialog,body}=valeDialog((confirming?"Confirmar pagamento — ":"Gerar pagamento — ")+displayName(person.nome));
    const open=openAmounts(person), grouped=new Set((person.pagamentos_gerados||[]).flatMap(b=>b.ids));
    const credits=[...open.holerites,...open.contas].filter(a=>!confirming||a.enviado);
    const vales=confirming?[]:open.vales;
    const checks=[],deductions=[];
    const manualAllowed=!confirming&&person.sem_holerite&&!credits.length;
    let manualInput=null;
    const status=e("p","nhf-muted"),total=e("strong","nhf-payment-total"),preview=e("textarea","nhf-payment-message");
    preview.readOnly=true;preview.rows=9;preview.hidden=true;
    const buttons=e("div","nhf-vale-actions");
    let quote=null;
    function item(list,record,label,value,checked,disabled=false){
      const row=e("label","nhf-payment-row"),cb=e("input");
      cb.type="checkbox";cb.checked=checked;cb.disabled=disabled;
      row.append(cb,e("span","",label),e("strong","",br(value)));
      list.push({cb,record,value:Math.round(number(value)*100)});
      cb.addEventListener("change",recalc);
      body.append(row);
    }
    function selection(){return {ids:checks.filter(x=>x.cb.checked).map(x=>x.record.id),vales:deductions.filter(x=>x.cb.checked).map(x=>x.record.id),include_sent:checks.some(x=>x.cb.checked&&x.record.enviado),...(manualInput?{manual_amount:manualInput.value.trim().replace(",",".")}:{})}}
    function recalc(){
      quote=null;preview.hidden=true;preview.value="";send.hidden=true;
      const manualValue=manualInput?Number(manualInput.value.replace(",",".")):0;
      const manualCents=Number.isFinite(manualValue)&&manualValue>0?Math.round(manualValue*100):0;
      const credit=checks.reduce((n,x)=>n+(x.cb.checked?x.value:0),0)+manualCents;
      const debit=deductions.reduce((n,x)=>n+(x.cb.checked?x.value:0),0);
      total.textContent=(confirming?"Total a confirmar: ":"Líquido a pagar: ")+fmt.format((credit-debit)/100);
      status.textContent=credit<=debit?"Selecione valores a receber superiores aos descontos.":!confirming&&selection().include_sent?"Atenção: incluiu conta já enviada. Confirme que ainda não foi paga.":"";
      calculate.disabled=(!selection().ids.length&&!manualCents)||credit<=debit;
    }
    const calculate=valeButton(confirming?"Registrar pagamento":"Conferir mensagem",async()=>{
      if(valeBusy)return;
      const selected=selection();
      if(confirming&&!await confirmVale("Confirma que o pagamento selecionado já foi efetuado?"))return;
      valeBusy=true;calculate.disabled=true;
      try{
        if(confirming){
          const result=await paymentApi(person,"pay",{ids:selected.ids,data_pagamento:day.value});
          const remaining=selected.ids.filter(i=>!result.paid.includes(i));
          if(remaining.length||result.vales_pendentes?.length){
            status.textContent="Pagamento registrado para "+result.paid.length+" conta(s). Pendências: "+remaining.length+" conta(s), "+(result.vales_pendentes?.length||0)+" baixa(s) de vale. Atualize antes de repetir.";
            await refresh();return;
          }
          dialog.close();await refresh();window.NHFeedback?.notify("Pagamento confirmado no Contas e em Funcionários.",false);
        }else{
          quote=await paymentApi(person,"quote",selected);
          preview.value=quote.message;preview.hidden=false;send.hidden=false;
          status.textContent="Confira a mensagem. O envio será registrado somente ao clicar em Gerar pagamento.";
        }
      }catch(err){status.textContent=err.message;await refresh();}
      finally{valeBusy=false;calculate.disabled=false;}
    },"nhf-btn");
    const send=valeButton("Gerar pagamento e marcar enviado",async()=>{
      if(valeBusy||!quote)return;
      const warning=selection().include_sent?"Há contas já enviadas. Confirme que ainda NÃO foram pagas e que a nova mensagem substitui a solicitação anterior. ":"";
      if(!await confirmVale(warning+"Registrar envio das contas selecionadas e reservar os descontos? O pagamento ainda não será marcado como pago."))return;
      valeBusy=true;send.disabled=true;calculate.disabled=true;
      try{
        const result=await paymentApi(person,"send",{...selection(),message:quote.message});
        preview.value=result.message;preview.hidden=false;
        status.textContent="Enviado para pagamento no Contas. Copie a mensagem abaixo.";
        send.hidden=true;calculate.hidden=true;
        for(const x of [...checks,...deductions])x.cb.disabled=true;
        if(manualInput)manualInput.disabled=true;
        copy.hidden=false;
        try{await navigator.clipboard.writeText(result.message);status.textContent="Enviado para pagamento e mensagem copiada.";}catch{}
        await refresh();
      }catch(err){status.textContent=err.message;send.hidden=true;calculate.hidden=true;await refresh();}
      finally{valeBusy=false;send.disabled=false;calculate.disabled=false;}
    },"nhf-btn");
    const copy=valeButton("Copiar mensagem",async()=>{
      try{await navigator.clipboard.writeText(preview.value);status.textContent="Mensagem copiada.";}
      catch{preview.focus();preview.select();status.textContent="Use Ctrl+C para copiar a mensagem selecionada.";}
    });
    send.hidden=true;copy.hidden=true;
    body.append(e("strong","","Créditos"),e("p","nhf-muted",confirming?"Marque somente as contas cujo pagamento já foi realizado.":"Valores líquidos cadastrados no Contas. Vales anteriormente abatidos não serão descontados novamente."));
    for(const a of credits){
      const locked=!confirming&&grouped.has(a.id);
      const suffix=locked?" · Já agrupado":a.enviado?" · Já enviado (em aberto)":"";
      item(checks,a,(a.competencia?"Holerite · "+monthLabel(a.competencia):a.referencia||a.documento||"Conta")+" · Venc. "+safeDate(a.vencimento)+suffix,a.valor,confirming||(!a.enviado&&!locked),locked);
    }
    if(manualAllowed){
      manualInput=field(body,"Valor a receber (R$)","amount","text","");
      manualInput.inputMode="decimal";manualInput.placeholder="0,00";
      manualInput.addEventListener("input",recalc);
      body.append(e("p","nhf-muted","Pagamento do mês: selecione os vales abaixo."));
    }else if(!credits.length)body.append(e("p","nhf-muted","Nenhum lançamento disponível para esta operação."));
    if(vales.length){
      body.append(e("strong","","Descontos — selecione as parcelas"));
      for(const v of vales)item(deductions,v,(v.titulo||"Vale")+" · Parcela "+v.parcela+" · "+monthLabel(v.competencia),v.saldo_a_descontar,false);
    }
    const day=confirming?field(body,"Data do pagamento","data_pagamento","date",paymentDate()):null;
    buttons.append(calculate,send,copy);
    body.append(total,status,preview,buttons);recalc();
  }
  function resendPaymentDialog(person){
    const {dialog,body}=valeDialog("Reenviar para pagamento — "+displayName(person.nome));
    const open=openAmounts(person),all=[...open.holerites,...open.contas].filter(a=>a.enviado);
    const grouped=new Set(),choices=[];
    for(const b of person.pagamentos_gerados||[]){
      for(const id of b.ids)grouped.add(id);
      const items=all.filter(a=>b.ids.includes(a.id));
      if(items.length===b.ids.length&&b.status==="sent")choices.push({ids:b.ids,items});
    }
    const ungrouped=all.filter(a=>!grouped.has(a.id));
    if(ungrouped.length)choices.push({ids:ungrouped.map(a=>a.id),items:ungrouped,legacy:true});
    const select=e("select",""),status=e("p","nhf-muted"),preview=e("textarea","nhf-payment-message");
    preview.readOnly=true;preview.rows=10;preview.hidden=true;
    for(const [i,c] of choices.entries()){
      const opt=e("option","",(c.legacy?"Lançamentos enviados":"Solicitação original")+" · "+c.ids.length+" conta(s) · "+br(c.items.reduce((n,a)=>n+number(a.valor),0)));
      opt.value=String(i);select.append(opt);
    }
    const checks=e("div",""),actions=e("div","nhf-vale-actions");
    let quote=null,requestSerial=0;
    const chosen=()=>Array.from(checks.querySelectorAll("input:checked")).map(x=>Number(x.value));
    function reset(){
      requestSerial++;quote=null;preview.hidden=true;preview.value="";send.disabled=true;
    }
    function paint(){
      reset();checks.replaceChildren();
      const c=choices[Number(select.value)];
      if(!c){status.textContent="Nenhuma solicitação integral em aberto. Confira pagamentos parciais no Contas.";calculate.disabled=true;return;}
      for(const a of c.items){
        const label=e("label","nhf-payment-row"),input=e("input");input.type="checkbox";input.value=String(a.id);input.checked=true;input.disabled=!c.legacy;
        label.append(input,e("span","",a.competencia?"Holerite · "+monthLabel(a.competencia)+" · "+safeDate(a.vencimento):a.referencia||a.observacoes||"Conta"),e("strong","",br(a.valor)));
        input.addEventListener("change",()=>{reset();calculate.disabled=!chosen().length;});
        checks.append(label);
      }
      status.textContent="Reenvie a solicitação somente se o pagamento ainda não foi realizado. Nenhum desconto será reaplicado.";
      calculate.disabled=false;
    }
    const calculate=valeButton("Conferir mensagem",async()=>{
      const run=++requestSerial;quote=null;send.disabled=true;preview.hidden=true;calculate.disabled=true;
      try{
        const result=await paymentApi(person,"resend_quote",{ids:chosen()});
        if(run!==requestSerial||!dialog.isConnected)return;
        quote=result;preview.value=result.message;preview.hidden=false;send.disabled=false;
        status.textContent="Confira a solicitação original antes de reenviar.";
      }catch(err){if(run===requestSerial)status.textContent=err.message;}
      finally{if(run===requestSerial)calculate.disabled=!chosen().length;}
    },"nhf-btn");
    const send=valeButton("Reenviar para pagamento",async()=>{
      if(!quote||valeBusy)return;
      if(!await confirmVale("Confirma que o pagamento ainda não foi efetuado? A mensagem será copiada para reenvio."))return;
      valeBusy=true;send.disabled=true;calculate.disabled=true;select.disabled=true;
      try{
        const fresh=await paymentApi(person,"resend_quote",{ids:quote.ids});
        if(fresh.message!==quote.message)throw new Error("Dados alterados. Confira a nova mensagem antes de reenviar.");
        try{await navigator.clipboard.writeText(fresh.message);status.textContent="Mensagem copiada. Cole no WhatsApp para reenviar.";}
        catch{preview.focus();preview.select();status.textContent="Pressione Ctrl+C para copiar a mensagem selecionada e cole no WhatsApp.";}
      }catch(err){status.textContent=err.message;quote=null;}
      finally{valeBusy=false;select.disabled=false;calculate.disabled=false;send.disabled=!quote;}
    },"nhf-btn");
    actions.append(calculate,send);body.append(e("strong","","Selecione a solicitação"),select,checks,status,preview,actions);
    select.addEventListener("change",paint);dialog.addEventListener("close",()=>{requestSerial++;});paint();
  }
  function openGeneratedPayment(person,batch){
    const {dialog,body}=valeDialog("Pagamento gerado — "+displayName(person.nome));
    const message=e("textarea","nhf-payment-message");message.readOnly=true;message.rows=10;message.value=batch.message;
    const status=e("p","nhf-muted",batch.status==="pending"?"Envio pendente de confirmação. Retome a operação existente.":"Mensagem do pagamento enviado.");
    const controls=e("div","nhf-vale-actions");
    const copy=valeButton("Copiar mensagem",async()=>{try{await navigator.clipboard.writeText(message.value);status.textContent="Mensagem copiada."}catch{message.focus();message.select();status.textContent="Use Ctrl+C para copiar."}});
    copy.hidden=batch.status==="pending";controls.append(copy);
    if(batch.status==="pending")controls.append(valeButton("Retomar envio",async()=>{
      if(valeBusy)return;valeBusy=true;
      try{const result=await paymentApi(person,"resume",{operation:batch.operation});message.value=result.message;copy.hidden=false;status.textContent="Envio confirmado. Copie a mensagem.";await refresh();}
      catch(err){status.textContent=err.message;await refresh();}
      finally{valeBusy=false;}
    },"nhf-btn"));
    body.append(status,message,controls);
  }
  async function changeEmployment(person){
    const active=person.ativo===false;
    if(!await confirmVale(active?"Reativar funcionário para novos pagamentos?":"Desligar funcionário? O histórico e as dívidas existentes serão preservados, mas novos pagamentos ficarão bloqueados."))return;
    try{
      const res=await fetch("/central/api/funcionarios/situacao",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({funcionario_id:person.id,ativo:active})});
      const result=await res.json();if(!res.ok||!result.ok)throw new Error(result.erro||"Não foi possível alterar a situação.");
      await refresh();pixFeedback(active?"Funcionário reativado.":"Funcionário desligado.");
    }catch(err){pixFeedback(err.message,true);}
  }
  function createStaffCard(person){
    const balance=openAmounts(person);
    const card=e("article","nhf-staff");
    card.dataset.personId=String(person.id);
    card.dataset.name=norm(person.nome);
    const header=e("button","nhf-staff-summary");
    header.type="button";header.setAttribute("aria-expanded","false");
    const who=e("span","nhf-person"),avatar=e("span","nhf-avatar",initials(person.nome));
    const copy=e("span","nhf-person-text");
    const nameLine=e("span","nhf-name-line");nameLine.append(e("strong","",displayName(person.nome)),monthlyIndicator(person));copy.append(nameLine);
    if(person.ativo===false)copy.append(e("small","nhf-muted","Desligado"));
    else if(person.sem_holerite)copy.append(e("small","nhf-muted","Sem holerite"));
    who.append(avatar,copy);header.append(who);
    function stat(title,value,kind){
      const cell=e("span","nhf-stat "+kind);
      cell.append(e("span","",title),e("strong","",br(value)));
      return cell;
    }
    header.append(
      stat("Saldo a pagar ao funcionário",balance.pagar,"payable"),
      stat("Vales a descontar",balance.descontar,"deduct"),
      (()=>{const arrow=e("span","nhf-chevron");arrow.append(staffIcon("chevron"));return arrow;})()
    );
    const detail=e("div","nhf-staff-details");
    detail.hidden=true;
    const loadDetails=()=>{
      if(detail.dataset.loaded==="1")return;
      const controls=e("div","nhf-vale-actions nhf-staff-actions");
      if(person.ativo!==false)controls.append(valeButton("Adicionar vale",()=>addVale(person.id),"nhf-btn"));
      // Gestão de cadastro e vales fica na engrenagem individual.
      if(person.ativo!==false&&(person.sem_holerite||[...balance.holerites,...balance.contas].some(a=>!(person.pagamentos_gerados||[]).some(b=>b.ids.includes(a.id)))))
        controls.append(valeButton("Gerar pagamento",()=>{if(!person.pix_cadastrado||person.id<0){staffSettings(person);pixFeedback("Cadastre a chave Pix antes de gerar o pagamento.",true);return;}paymentDialog(person);},"nhf-btn"));
      if(person.id>0){
        if([...balance.holerites,...balance.contas].some(a=>a.enviado))
          controls.append(valeButton("Confirmar pagamento",()=>paymentDialog(person,true),"nhf-btn"));
        if([...balance.holerites,...balance.contas].some(a=>a.enviado))
          controls.append(valeButton("Reenviar para pagamento",()=>resendPaymentDialog(person),"nhf-btn"));
        if(paidRows(person).length)controls.append(valeButton("Enviar comprovante",()=>receiptDialog(person),"nhf-btn"));
      }
      detail.append(controls,makeTable(person),makeHistory(person));
      detail.dataset.loaded="1";
    };
    header.addEventListener("click",()=>{
      const opening=detail.hidden;
      if(opening)loadDetails();
      detail.hidden=!opening;
      header.setAttribute("aria-expanded",String(opening));
      card.classList.toggle("is-open",opening);
      state.openId=opening?person.id:null;
    });
    const top=e("div","nhf-staff-top");
    const gear=iconButton("settings","Configurações de "+displayName(person.nome),()=>staffSettings(person),"nhf-staff-gear");
    top.append(header,gear);card.append(top,detail);
    if(person.id===state.openId){
      loadDetails();detail.hidden=false;
      header.setAttribute("aria-expanded","true");
      card.classList.add("is-open");
    }
    card.dataset.pagar=String(balance.pagar);
    card.dataset.vales=String(balance.descontar);
    card.dataset.paid=String(paidRows(person).length);
    card.dataset.valeCount=String(person.quantidade_vales||0);
    state.cards.set(person.id,card);
    return card;
  }
  function applyFilters(){
    const q=norm(state.filters.q),status=state.filters.status;
    const people=state.data?.funcionarios||[];
    let shown=0;
    for(const person of people){
      const card=state.cards.get(person.id);
      if(!card)continue;
      const amount=Number(card.dataset.pagar),vales=Number(card.dataset.vales);
      const matchName=!q||norm(person.nome).includes(q);
      const active=person.ativo!==false;
      const matchStatus=status==="all"||(status==="inactive"&&!active)||(status==="active"&&active)||
        (status==="pending"&&active&&(amount>0||vales>0||person.sem_holerite))||
        (status==="payable"&&amount>0)||
        (status==="vales"&&vales>0)||
        (status==="paid"&&Number(card.dataset.paid)>0)||
        (status==="valeHistory"&&Number(card.dataset.valeCount)>0);
      card.hidden=!(matchName&&matchStatus);
      if(!card.hidden)shown++;
    }
    setText("listSubtitle",shown+" de "+people.length);
    $("emptyFiltered").hidden=shown!==0;
  }
  let pixSaving=false;
  function pixFeedback(message,error=false){
    if(window.NHFeedback){window.NHFeedback.notify(message,error);return;}
    const toast=$("toast");
    toast.hidden=false;toast.textContent=message;
    toast.classList.toggle("error",error);
  }
  function staffSettings(person){
    const {dialog,body}=valeDialog("Configurações — "+displayName(person.nome));
    const form=e("form","nhf-vale-form");body.append(form);
    const name=field(form,"Nome do funcionário","nome","text",person.nome);name.maxLength=160;
    const pix=field(form,"Chave Pix","chave_pix","password",person.chave_pix||"",false);
    pix.maxLength=150;pix.autocomplete="off";
    const pixActions=e("div","nhf-vale-actions");
    const show=valeButton("Mostrar Pix",()=>{pix.type=pix.type==="password"?"text":"password";show.textContent=pix.type==="password"?"Mostrar Pix":"Ocultar Pix";});
    pixActions.append(show,valeButton("Copiar Pix",async()=>{try{await navigator.clipboard.writeText(pix.value);pixFeedback("Chave Pix copiada.");}catch{pix.focus();pix.select();}}));form.append(pixActions);
    const save=e("button","nhf-btn","Salvar cadastro");save.type="submit";form.append(save);
    const status=e("p","nhf-muted");form.append(status);
    async function request(route,payload){
      const res=await fetch("/central/api/funcionarios/"+route,{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify(payload)});
      const result=await res.json();if(!res.ok||!result.ok)throw new Error(result.erro||"Não foi possível salvar.");return result;
    }
    form.addEventListener("submit",async event=>{
      event.preventDefault();if(pixSaving||valeBusy)return;
      pixSaving=true;valeBusy=true;save.disabled=true;
      let eid=person.id,previous=person.nome,oldPix=person.chave_pix||"";
      try{
        const nextName=name.value.trim(),key=pix.value.trim();
        if(!nextName)throw new Error("Informe o nome.");
        if(nextName!==previous){
          const r=await request("renomear",{funcionario_id:eid,nome:nextName,nome_anterior:previous});
          eid=Number(r.funcionario_id);previous=nextName;person.id=eid;person.nome=nextName;
        }
        if(key!==oldPix){
          const r=await request("pix",{funcionario_id:eid,chave_pix:key,chave_anterior:oldPix});
          eid=Number(r.funcionario_id);person.id=eid;person.chave_pix=key;
        }
        state.openId=eid;dialog.close();pixFeedback("Cadastro atualizado.");
      }catch(err){status.textContent=err.message;}
      finally{pixSaving=false;valeBusy=false;save.disabled=false;await refresh();}
    });
    const actions=e("div","nhf-vale-actions");
    actions.append(valeButton("Gerenciar vales",()=>{dialog.close();manageVales(person);}),
      valeButton(person.ativo===false?"Reativar funcionário":"Desligar funcionário",()=>{dialog.close();changeEmployment(person);}));
    for(const batch of person.pagamentos_gerados||[]){
      if(batch.status==="pending")actions.append(valeButton("Retomar envio pendente",()=>{dialog.close();openGeneratedPayment(person,batch);}));
    }
    body.append(actions);
  }
  function monthlyIndicator(person){
    const p=person.pagamento_mes||{},status=p.estado||"none";
    const labels={none:"Nenhum pagamento do mês enviado",partial:"Pagamento do mês parcialmente enviado",sent:"Pagamento do mês enviado",paid:"Pagamento do mês quitado"};
    const mark=e("span","nhf-month-status "+status);mark.append(staffIcon(status==="none"?"clock":status));
    mark.title=(labels[status]||labels.none)+(p.total?" · "+p.pagos+"/"+p.total+" quitados":"");
    mark.setAttribute("aria-label",mark.title);mark.setAttribute("role","img");
    return mark;
  }
  function render(data){
    if(!Array.isArray(data.funcionarios))
      throw new Error("Lista de funcionários indisponível.");
    state.data=data;
    // Configurações individuais são abertas sob demanda.
    state.cards.clear();
    const list=$("staffList");list.replaceChildren();
    const people=data.funcionarios.slice().sort(alphabetical);
    let pendingPeople=0,totalPay=0,totalVale=0;
    for(const person of people){
      const open=openAmounts(person);
      totalPay+=open.pagar;totalVale+=open.descontar;
      if(open.pagar||open.descontar)pendingPeople++;
      list.append(createStaffCard(person));
    }
    setText("metricPeople",pendingPeople);
    setText("metricTotal",br(totalPay));
    setText("metricVales",br(totalVale));
    const empty=e("p","nhf-empty","Nenhum funcionário corresponde a este filtro.");
    empty.id="emptyFiltered";empty.hidden=true;list.append(empty);
    applyFilters();
  }
  async function refresh(){
    if(state.loading||pixSaving||document.querySelector?.("[data-nh-draft=\"pix\"]"))return;
    state.loading=true;$("refresh").disabled=true;
    $("refresh").textContent="Consultando…";
    try{
      const response=await fetch("/central/api/funcionarios/painel",{
        credentials:"same-origin",cache:"no-store",
        headers:{"Accept":"application/json"}
      });
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.erro||"Falha ao consultar Funcionários.");
      render(data);
    }catch(error){
      const list=$("staffList");
      list.replaceChildren(e("p","nhf-failed",
        "Não foi possível consultar os valores em aberto. "+(error.message||"")));
    }finally{
      state.loading=false;$("refresh").disabled=false;
      $("refresh").textContent="Atualizar";
    }
  }
  $("search").addEventListener("input",event=>{
    state.filters.q=event.target.value;applyFilters();
  });
  $("statusFilter").addEventListener("change",event=>{
    state.filters.status=event.target.value;applyFilters();
  });
  $("historyFilter").addEventListener("click",()=>{
    $("statusFilter").value="paid";
    state.filters.status="paid";
    applyFilters();
  });
  $("addVale").addEventListener("click",()=>addVale());
  $("registerValeEmployee").addEventListener("click",registerValeEmployee);
  $("refresh").addEventListener("click",refresh);
  refresh();
})();
