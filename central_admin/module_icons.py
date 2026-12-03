"""Identidade circular de cada módulo da Central, SVGs autorais e sem dependências."""
from xml.sax.saxutils import escape

ICONS = {
    "inicio": ("Central Novo Horizonte", '<path d="M12 45 32 26l20 19M19 40v17h26V40M28 57V45h8v12"/><path d="M12 20h40M22 15h20"/>'),
    "contas": ("Contas", '<rect x="13" y="23" width="38" height="29" rx="5"/><path d="M13 28v-9a5 5 0 0 1 5-5h27v9M51 34h-12a5 5 0 0 0 0 10h12M39 39h1"/>'),
    "recebimentos": ("Recebimentos", '<path d="M13 25 32 15l19 10v23L32 58 13 48zM13 25l19 10 19-10M32 35v23M23 20l18 10"/><path d="M32 7v12m-5-5 5 5 5-5"/>'),
    "controles": ("Meus Controles", '<path d="M18 14v36M32 14v36M46 14v36"/><rect x="12" y="23" width="12" height="9" rx="3" fill="white" stroke="none"/><rect x="26" y="36" width="12" height="9" rx="3" fill="white" stroke="none"/><rect x="40" y="19" width="12" height="9" rx="3" fill="white" stroke="none"/>'),
    "transportadoras": ("Transportadoras", '<path d="M10 20h29v27H10zM39 29h9l7 9v9H39M43 30v9h11"/><circle cx="20" cy="49" r="6" fill="#bd477b"/><circle cx="46" cy="49" r="6" fill="#bd477b"/><path d="M15 28h17M15 34h11"/>'),
    "funcionarios": ("Funcionários", '<circle cx="32" cy="22" r="8"/><path d="M17 49v-5c0-7 6-12 15-12s15 5 15 12v5zM19 16a7 7 0 0 0-3 13M45 16a7 7 0 0 1 3 13M15 34c-5 1-8 5-8 10v3h6M49 34c5 1 8 5 8 10v3h-6"/>'),
    "documentos": ("Documentos", '<path d="M19 13h22l10 10v28a3 3 0 0 1-3 3H19a3 3 0 0 1-3-3V16a3 3 0 0 1 3-3zM41 13v11h10M23 32h21M23 40h21M23 47h13"/><path d="M11 20v32a7 7 0 0 0 7 7h26"/>'),
    "vinculos": ("Vínculos", '<path d="m29 22 7-7a10 10 0 0 1 14 14l-7 7M35 42l-7 7a10 10 0 0 1-14-14l7-7M24 40l16-16"/>'),
    "relatorios": ("Relatórios", '<path d="M13 13v39h39M22 44V34h7v10M34 44V25h7v19M46 44V17h7v27"/><path d="m19 25 11-9 9 3 12-8"/>'),
}


def module_icon(module):
    label, glyph = ICONS.get(module, ICONS["inicio"])
    # Mesma família de cores e geometria em todos os módulos.
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96" role="img" aria-label="'+escape(label)+'">'
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1" gradientUnits="objectBoundingBox">'
        '<stop offset="0" stop-color="#f27db1"/><stop offset=".48" stop-color="#e76592"/>'
        '<stop offset="1" stop-color="#f8bd65"/></linearGradient>'
        '<radialGradient id="h" cx=".16" cy=".12" r=".9"><stop stop-color="#fff" stop-opacity=".26"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>'
        '<circle cx="48" cy="48" r="47" fill="url(#g)"/><circle cx="48" cy="48" r="47" fill="url(#h)"/>'
        '<g transform="translate(16 16)" fill="none" stroke="#5c244d" stroke-opacity=".24" stroke-width="4.8" stroke-linecap="round" stroke-linejoin="round">'+glyph+'</g>'
        '<g transform="translate(16 15)" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round">'+glyph+'</g></svg>'
    ).encode("utf-8")
