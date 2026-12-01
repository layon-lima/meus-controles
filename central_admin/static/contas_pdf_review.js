"use strict";
/*
 * Central Novo Horizonte — conferência de conta e PDF lado a lado.
 * Usa os MESMOS elementos e funções do formulário CONTAS 4, sem
 * interceptar Salvar, Cancelar, OCR, holerites, R2 ou cópia Windows.
 * O arquivo já está na memória do navegador durante a prévia.
 */
(() => {
  if (!location.pathname.startsWith("/central/modules/contas/")) return;
  const backdrop = document.getElementById("backdrop");
  if (!backdrop) return;

  let form = null, identity = null, objectURL = null, requestSerial = 0;
  const $ = id => document.getElementById(id);

  function sourceFor(formElement) {
    if (!formElement) return null;
    // No cadastro/importação o documento é o File exato que o usuário
    // arrastou. O processo original gerencia seu ticket e validações.
    const upload = typeof pendingImportPDF === "undefined" ? null : pendingImportPDF;
    const file = upload?.file;
    if (file && /\.pdf$/i.test(String(file.name || "")) &&
        typeof file.size === "number" && file.size >= 5)
      return {kind:"file", identity:file, file, ticket:upload.ticket, name:file.name};

    // Não reutilizar o PDF de uma linha que ficou selecionada na tabela
    // quando o usuário abre "Nova conta" manualmente. A conta selecionada
    // só é fonte válida quando o formulário é de edição/releitura.
    const heading = String($("dialogTitle")?.textContent || "").trim();
    if (heading !== "Editar conta" && heading !== "Revisar cadastro pelo PDF")
      return null;
    // Na edição/releitura de uma conta existente, ler a versão atual
    // (R2/VPS) pelo endpoint já protegido do próprio CONTAS 4.
    const accountId = typeof selected === "undefined" ? null : Number(selected);
    const item = typeof accounts === "undefined" ? null :
      accounts.find(x => Number(x.id) === accountId);
    if (item?.has_pdf && Number.isSafeInteger(accountId) && accountId > 0)
      return {kind:"saved", identity:"account:"+accountId,
        accountId, name:String(item.observacoes || "PDF da conta")};
    return null;
  }

  function destroy() {
    ++requestSerial;
    form = null;identity = null;
    backdrop.classList.remove("nh-pdf-review-split");
    document.body.classList.remove("nh-pdf-review-open");
    const viewer = $("nh-account-pdf-review");
    if (viewer) viewer.remove();
    if (objectURL) {
      URL.revokeObjectURL(objectURL);
      objectURL = null;
    }
  }

  function viewerElements(source) {
    const section = document.createElement("section");
    section.id = "nh-account-pdf-review";
    section.className = "nh-pdf-review";
    section.setAttribute("aria-label", "Visualizador do PDF original");
    const head = document.createElement("header");
    head.className = "nh-pdf-review-head";
    const description = document.createElement("div");
    description.className = "nh-pdf-review-description";
    const eyebrow = document.createElement("small");
    eyebrow.textContent = "DOCUMENTO ORIGINAL";
    const title = document.createElement("strong");
    title.id = "nh-pdf-review-name";
    title.textContent = source.name || "Documento PDF";
    title.title = source.name || "Documento PDF";
    description.append(eyebrow, title);

    const controls = document.createElement("div");
    controls.className = "nh-pdf-review-controls";
    const link = document.createElement("a");
    link.id = "nh-pdf-review-open";
    link.target = "_blank";link.rel = "noopener noreferrer";
    link.textContent = "Abrir em outra guia";
    link.setAttribute("aria-label","Abrir este PDF em outra guia");
    link.hidden = true;
    controls.append(link);
    head.append(description,controls);

    const viewport = document.createElement("div");
    viewport.className = "nh-pdf-review-viewport";
    const status = document.createElement("p");
    status.id = "nh-pdf-review-status";
    status.setAttribute("role","status");
    status.textContent = "Preparando visualização do PDF…";
    viewport.append(status);
    const hint = document.createElement("p");
    hint.className = "nh-pdf-review-hint";
    hint.textContent =
      "Use os controles para ampliar ou trocar de página. Para pesquisa de texto, abra o PDF em outra guia.";
    section.append(head,viewport,hint);
    return {section,viewport,status,link};
  }

  async function showPDF(parts,blob,serial,source) {
    if (serial !== requestSerial || !parts.section.isConnected) return;
    if (blob.size < 5 || !(blob.type === "application/pdf" ||
                          blob.type === "" || blob.type === "application/octet-stream")) {
      parts.status.textContent = "O servidor não retornou um PDF válido.";
      return;
    }
    // URL local da sessão: o arquivo não sai do navegador nem entra em
    // qualquer serviço de terceiros. Revogar ao fechar/trocar de conta.
    const pdf = blob.type === "application/pdf" ? blob :
      new Blob([blob], {type:"application/pdf"});
    objectURL = URL.createObjectURL(pdf);
    parts.link.href = objectURL;
    parts.link.hidden = false;
    const toolbar = document.createElement("div");
    toolbar.className = "nh-pdf-review-page-toolbar";
    const button = (label, title) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = label; b.title = title;
      toolbar.append(b); return b;
    };
    const prev = button("‹", "Página anterior");
    const counter = document.createElement("span");
    counter.setAttribute("aria-live","polite");toolbar.append(counter);
    const next = button("›", "Próxima página");
    const minus = button("−", "Reduzir zoom");
    const plus = button("+", "Ampliar zoom");
    const fit = button("Ajustar", "Ajustar à largura");
    const retry = button("Tentar novamente", "Recarregar página");
    retry.hidden = true;
    const scroll = document.createElement("div");
    scroll.className = "nh-pdf-review-page-scroll";
    const image = document.createElement("img");
    image.alt = "Página do PDF";image.className = "nh-pdf-review-page-image";
    const status = document.createElement("p");
    status.setAttribute("role","status");scroll.append(status,image);
    image.hidden = true;
    parts.viewport.replaceChildren(toolbar,scroll);
    let page = 1, pages = 0, zoom = 100, loading = false;
    const cache = new Map();
    const adjust = () => { image.style.width = zoom+"%"; };
    function controls(){
      counter.textContent = pages ? page+" / "+pages : "Página "+page;
      prev.disabled=loading||page<=1;next.disabled=loading||!pages||page>=pages;
      minus.disabled=zoom<=50;plus.disabled=zoom>=250;
    }
    async function load(target){
      if(loading||serial!==requestSerial||!parts.section.isConnected)return;
      page=target;loading=true;retry.hidden=true;controls();
      status.hidden=false;status.textContent="Carregando página "+page+"…";image.hidden=true;
      try{
        let result=cache.get(page);
        if(!result){
          const payload={page};
          if(source.kind==="file"){
            if(!source.ticket)throw new Error("Prévia expirada. Abra o PDF em outra guia.");
            payload.ticket=source.ticket;
          }else payload.account_id=source.accountId;
          const request=()=>fetch("/central/modules/contas/api/pdf-review/page",{
            method:"POST",credentials:"same-origin",cache:"no-store",
            headers:{"Content-Type":"application/json",
              "X-Local-Token":typeof token==="undefined"?"":String(token||"")},
            body:JSON.stringify(payload)
          });
          let response=await request();
          if(response.status===403&&typeof renewSessionToken==="function"){
            await renewSessionToken();response=await request();
          }
          result=await response.json().catch(()=>({}));
          if(!response.ok||!result.ok||!result.image||!Number.isInteger(result.pages))
            throw new Error(result.error||"Não foi possível renderizar a página.");
          if(cache.size>=4)cache.delete(cache.keys().next().value);
          cache.set(page,result);
        }
        if(serial!==requestSerial||!parts.section.isConnected)return;
        pages=result.pages;image.src="data:image/png;base64,"+result.image;
        image.alt="Página "+page+" de "+pages+" do PDF";
        adjust();image.hidden=false;status.hidden=true;
        scroll.scrollTop=0;scroll.scrollLeft=0;
      }catch(error){
        if(serial!==requestSerial||!parts.section.isConnected)return;
        status.textContent=(error.message||"Falha ao carregar página.")+" Você ainda pode abrir o PDF em outra guia.";
        retry.hidden=false;
      }finally{loading=false;controls();}
    }
    prev.addEventListener("click",()=>load(page-1));
    next.addEventListener("click",()=>load(page+1));
    retry.addEventListener("click",()=>load(page));
    minus.addEventListener("click",()=>{zoom=Math.max(50,zoom-25);adjust();controls();});
    plus.addEventListener("click",()=>{zoom=Math.min(250,zoom+25);adjust();controls();});
    fit.addEventListener("click",()=>{zoom=100;adjust();controls();});
    await load(1);
  }

  async function fetchAccountPDF(accountId) {
    const endpoint = "/central/modules/contas/api/accounts/" + accountId + "/pdf";
    const request = () => fetch(endpoint,{
      credentials:"same-origin",cache:"no-store",
      headers:{"X-Local-Token":
        typeof token === "undefined" ? "" : String(token || "")}
    });
    let response = await request();
    if (response.status === 403 && typeof renewSessionToken === "function") {
      await renewSessionToken();
      response = await request();
    }
    if (!response.ok) {
      const error = await response.json().catch(()=>({}));
      throw new Error(error.error || "PDF não encontrado no R2/VPS.");
    }
    const blob = await response.blob();
    if (blob.size < 5 || blob.size > 30 * 1024 * 1024)
      throw new Error("O PDF possui tamanho inválido.");
    return blob;
  }

  async function attach(source) {
    const serial = requestSerial;
    const parts = viewerElements(source);
    const dialog = backdrop.querySelector(".dialog");
    if (!dialog) return;
    dialog.appendChild(parts.section);
    backdrop.classList.add("nh-pdf-review-split");
    document.body.classList.add("nh-pdf-review-open");

    if (source.kind === "file") {
      // Este arquivo já está em memória no fluxo OCR (inclusive lotes).
      await showPDF(parts,source.file,serial,source);
      return;
    }
    try {
      const blob = await fetchAccountPDF(source.accountId);
      await showPDF(parts,blob,serial,source);
    } catch(error) {
      if (serial === requestSerial && parts.status.isConnected)
        parts.status.textContent = error.message || "Falha ao carregar o PDF.";
    }
  }

  function syncReview() {
    const visible = backdrop.classList.contains("show");
    const currentForm = visible ? $("accountForm") : null;
    const source = visible ? sourceFor(currentForm) : null;
    if (!visible || !currentForm || !source) {
      if (form || $("nh-account-pdf-review")) destroy();
      return;
    }
    if (form === currentForm && identity === source.identity) return;
    destroy();
    form = currentForm;identity = source.identity;
    attach(source);
  }

  // Observa apenas a estrutura já existente. Não reconstrói o formulário,
  // não altera campos nem cria um segundo ciclo de aprovação.
  const observer = new MutationObserver(syncReview);
  observer.observe(backdrop,{
    attributes:true,attributeFilter:["class"],
    childList:true,subtree:true
  });
  syncReview();

  window.addEventListener("pagehide",()=>{
    observer.disconnect();destroy();
  },{once:true});
})();
