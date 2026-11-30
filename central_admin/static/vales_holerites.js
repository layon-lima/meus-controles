"use strict";
/* Holerite: valor integral do documento. Descontos só em Gerar pagamento. */
(() => {
  if (!location.pathname.startsWith("/central/modules/contas/")) return;
  const $=id=>document.getElementById(id);
  function inspect(){
    const form=$("accountForm");
    if(!form||!$("backdrop")?.classList.contains("show"))return;
    let info=form.querySelector("#nh-vales-payroll");
    if(!info){
      info=document.createElement("section");
      info.id="nh-vales-payroll";info.className="nh-vales-payroll";
      info.textContent="Os vales serão escolhidos exclusivamente em Funcionários → Gerar pagamento. Cadastre o valor integral do holerite, sem abater vales.";
      info.hidden=true;
      form.append(info);
      $("isHolerite")?.addEventListener("change",inspect);
    }
    info.hidden=$("isHolerite")?.value!=="sim";
  }
  const overlay=$("backdrop");if(!overlay)return;
  new MutationObserver(inspect).observe(overlay,{attributes:true,attributeFilter:["class"],childList:true,subtree:true});
  inspect();
  // Reconciliar somente descontos de pagamentos realmente confirmados.
  window.setTimeout(async()=>{
    try{
      const res=await fetch("/central/api/vales-holerites/reconciliar",{
        method:"POST",credentials:"same-origin",cache:"no-store",
        headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({todos:true})});
      const data=await res.json();
      const problems=(data.pendentes||[]).filter(p=>p.status==="precisa_conferencia"||(p.erros||[]).length);
      if(problems.length){
        const banner=document.createElement("aside");banner.className="nh-vales-reconcile-warning";
        banner.textContent="Algumas baixas de vales precisam de conferência. Consulte Funcionários.";
        banner.setAttribute("role","status");document.body.append(banner);
      }
    }catch{}
  },1300);
})();
