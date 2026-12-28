# Plan paso a paso para lanzar y promocionar NUMAN (`numan-lang`)

> Documento operativo con todos los pasos pendientes fuera del código técnico (ya implementado y verificado en `v0.4.0`).
> Repositorio: https://github.com/manusaler194/numan-lang

---

## Resumen de fases

| Fase | Objetivo | Criterio de salida |
|---|---|---|
| **1. Despliegue web** | Tener `/landing`, `/playground`, `/tutorial` y `/widget` en una URL pública | Cualquiera puede probar `numan break` sin instalar nada |
| **2. Validación en frío** | Comprobar que 10–15 desarrolladores entienden NUMAN en 30 segundos | ≥ 70 % entiende la propuesta sin explicaciones previas |
| **3. Paquetes y seguridad** | Publicar `numan-lang` en npm, extensión en VS Code y auditar `I8` | `npm install -g numan-lang` funciona y `I8` tiene revisión externa |
| **4. Activos de lanzamiento** | Grabar vídeo de 45 s, redactar artículo técnico en inglés y preparar benchmark | Vídeo, artículo y PR a `js-framework-benchmark` listos |
| **5. Lanzamiento público** | Publicar en Show HN, Reddit, Lobsters y redes técnicas | Publicado y atendido durante las primeras 48 h |
| **6. Comunidad y `1.0`** | Conseguir usuarios reales, co-mantenedor y estabilizar la API | ≥ 1 caso real en producción y sintaxis congelada (`v1.0.0`) |

---

## Fase 1 — Despliegue público del Playground (Semana 1)

El compilador (`src/compiler.mjs`), el *breaker* (`src/breaker.mjs`) y el puente (`runtime/volt-bridge.mjs`) funcionan 100 % en el navegador sin backend Node.

1. **Prepara los artefactos Wasm de demo:**
   ```bash
   npm test
   npm run fuzz
   npm run build
   ```
2. **Despliega como sitio estático** (Cloudflare Pages, Vercel o GitHub Pages):
   - Incluye `examples/`, `src/`, `runtime/` y `dist/`.
   - Configura la ruta raíz `/` hacia `examples/landing.html` (y asegúrate de que `/playground`, `/tutorial`, `/widget` e `/index.html` resuelvan correctamente).
3. **Verificación en producción:**
   - Abre `/landing` y comprueba los 4 enlaces principales.
   - Abre `/playground`, selecciona *Shopping Cart*, pulsa **`Run numan break`** y confirma que encuentra la secuencia mínima de 4 pasos y revierte el estado.

---

## Fase 2 — Validación en frío con 10–15 desarrolladores (Semana 1–2)

Antes de hacer ruido público, valida que el mensaje se entiende a la primera.

1. **Envía el enlace de `/landing` y `/playground`** a 10–15 programadores sin explicarles antes qué hace NUMAN.
2. **Hazles estas 3 preguntas exactas:**
   - *"En 30 segundos, ¿qué hace NUMAN y para qué lo usarías?"*
   - *"Prueba el carrito en `/playground` y pulsa `Run numan break`: ¿entiendes qué ha pasado?"*
   - *"¿En qué parte de tu trabajo o proyecto actual probarías algo así?"*
3. **Criterio de ajuste:**
   - Si menos del 70 % entiende el concepto rápido, reescribe el titular y las 6 tarjetas de `examples/landing.html` antes de pasar a la Fase 4.

---

## Fase 3 — Publicación en npm, VS Code y auditoría de seguridad (Semana 2)

### 3.1 Publicar `numan-lang` en npm
1. Comprueba disponibilidad del nombre:
   ```bash
   npm view numan-lang
   ```
2. Inicia sesión y verifica el contenido del paquete antes de publicar:
   ```bash
   npm login
   npm pack --dry-run
   ```
3. Publica:
   ```bash
   npm publish --access public
   ```
4. Prueba la instalación limpia en otra carpeta:
   ```bash
   npx numan-lang help
   ```

### 3.2 Publicar la extensión de VS Code (`editors/vscode`)
1. Instala la herramienta oficial:
   ```bash
   npm install -g @vscode/vsce
   ```
2. Desde `editors/vscode/`:
   ```bash
   vsce package
   vsce publish
   ```

### 3.3 Auditoría externa de seguridad (`I8`)
- Antes de anunciar públicamente *"widgets de terceros seguros en producción"*, pide a un especialista externo en seguridad web (XSS, CSP, Shadow DOM, Wasm) que intente romper:
  - `runtime/volt-bridge.mjs` (política `allow="..."`, `assertSafeAttr`, `inject_style`)
  - `examples/widget.html`
- Documenta cualquier hallazgo en `SECURITY.md` y corrígelo antes del lanzamiento.

---

## Fase 4 — Activos de lanzamiento (Semana 3)

### 4.1 Vídeo demo de 45 segundos
Graba pantalla en `/playground` (en inglés, sin rodeos):

| Segundos | Qué se ve en pantalla | Qué dices / subtitulas |
|---|---|---|
| **0–10 s** | Carrito de compra normal | *"This shopping cart can end up owing you money. See how?"* |
| **10–20 s** | Señalas `invariant "total >= 0" total >= 0` | *"You declare what must never happen."* |
| **20–35 s** | Pulsas **`Run numan break`** → 4 pasos | *"No tests written. NUMAN searches and shrinks the bug."* |
| **35–45 s** | El estado se revierte solo + URL | *"Every failed event rolls back automatically. Try to break it."* |

### 4.2 Artículo técnico principal (en inglés)
- **Título:** *"Transactional UI: what happens when every click is a database transaction"*
- **Estructura recomendada:**
  1. El problema: errores en mitad de un evento dejan el estado de la UI corrupto.
  2. La regla de los eventos atómicos (diagrama + flujo).
  3. Qué sale gratis de esa regla: rollback (`I1`), GC entre eventos (`I2`), búfer binario Wasm (`I3`), Undo/Redo (`I5`), `numan break` (`I15`) y replay (`I6` / `I20`).
  4. **Sección honesta de limitaciones** enlazando directamente a `docs/LIMITATIONS.md` y `docs/MIGRATION_FROM_REACT.md`.
  5. Enlace directo al `/playground` interactivo.

### 4.3 Benchmark oficial (`krausest/js-framework-benchmark`)
1. Haz fork de `https://github.com/krausest/js-framework-benchmark`.
2. Añade `frameworks/keyed/numan` partiendo de `examples/js-framework-bench.volt` + `runtime/volt-bridge.mjs`.
3. Ejecuta el runner oficial en local, verifica todos los tests `keyed` y abre la Pull Request.

---

## Fase 5 — Lanzamiento público coordinado (Semana 4)

### 5.1 Show HN (Hacker News)
- **Título:** `Show HN: NUMAN – Declare UI invariants, roll back panics, and auto-break your app in Wasm`
- **Texto base:**
  > I'm building NUMAN (`numan-lang`), a small zero-dependency UI language that compiles to WebAssembly. Every UI interaction runs as an atomic transaction: you declare invariants such as `total >= 0`, any violating or panicking event rolls back state and DOM byte-for-byte, and `numan break` searches for minimal failing sequences with no tests written. It is early (`v0.4.0`) and has clear limits (`docs/LIMITATIONS.md`). Try breaking the cart example in the browser playground and tell me where the idea falls apart.

### 5.2 Comunidades técnicas (adaptar el enfoque, no hacer spam idéntico)
- **`r/WebAssembly`:** destaca el recolector de basura entre eventos (pila vacía) y el búfer binario de comandos DOM en memoria lineal.
- **`r/ProgrammingLanguages`:** destaca la semántica transaccional, el analizador estático sin `null` (`Option`/`Result`) y `numan break`.
- **`r/webdev`:** destaca el vídeo de 45 s, el caso del carrito, Undo/Redo en una línea y Web Components auditables (`numan audit`).
- **Lobsters / X / LinkedIn:** comparte el vídeo de 45 s junto al enlace del artículo y el playground.

### 5.3 Regla de las primeras 48 horas
- Responde a todos los comentarios técnicos con datos reproducibles.
- No prometas *"más rápido que React/JS en el DOM"* ni *"imposible de romper"*.
- Si alguien encuentra un bug real, agradécelo, abre un issue en GitHub y corrígelo rápido.

---

## Fase 6 — Tracción, comunidad y `v1.0.0` (Meses 2–6)

1. **Activa GitHub Discussions** en `manusaler194/numan-lang` y etiqueta 5–10 tareas claras como `good first issue`.
2. **Enfócate en el mercado de entrada nº 1:** widgets embebibles de terceros (`<volt-cart allow="...">` + `numan audit`) y herramientas con estado crítico / Undo-Redo.
3. **Consigue hitos reales antes de `1.0`:**
   - Al menos **1 usuario externo** usándolo en un proyecto real.
   - Al menos **1 co-mantenedor** o revisor habitual.
4. **Congela la sintaxis para `v1.0.0`** con compromiso de compatibilidad hacia atrás.
