# Volt — Hoja de ruta para convertirlo en un lenguaje innovador, útil y famoso

> Documento de planificación y diseño. Fecha: 28/12/2026. Proyecto evaluado: `volt-lang 0.3.0`.
> Este documento **no modifica el código**: describe qué construir, por qué, en qué orden y cómo demostrar que funciona.

---

## Índice

- [Empieza aquí: la apuesta](#empieza-aquí-la-apuesta)
- [Cambios de esta revisión](#cambios-de-esta-revisión)
0. [Expectativas honestas](#0-expectativas-honestas)
1. [Estado actual del proyecto](#1-estado-actual-del-proyecto)
2. [Lecciones de los lenguajes que lo consiguieron](#2-lecciones-de-los-lenguajes-que-lo-consiguieron)
3. [La idea central: eventos atómicos](#3-la-idea-central-eventos-atómicos)
4. [Las 13 innovaciones de Volt](#4-las-13-innovaciones-de-volt)
- [4 bis. Segunda ola: la app que se defiende sola](#4-bis-segunda-ola-la-app-que-se-defiende-sola)
5. [Comparativa con otros lenguajes y frameworks](#5-comparativa-con-otros-lenguajes-y-frameworks)
6. [Superpoder y posicionamiento](#6-superpoder-y-posicionamiento)
7. [Cómo se vería una app en Volt 1.0](#7-cómo-se-vería-una-app-en-volt-10)
8. [Las demos "¡ajá!"](#8-las-demos-ajá)
9. [Condiciones necesarias (checklist maestro)](#9-condiciones-necesarias-checklist-maestro)
10. [Hoja de ruta por fases](#10-hoja-de-ruta-por-fases)
11. [Experimentos de validación](#11-experimentos-de-validación)
12. [Lanzamiento](#12-lanzamiento)
13. [Comunidad, estabilidad y 1.0](#13-comunidad-estabilidad-y-10)
14. [Métricas de éxito](#14-métricas-de-éxito)
15. [Riesgos](#15-riesgos)
16. [Arquitectura del compilador](#16-arquitectura-del-compilador)
17. [Todos los pasos, en orden](#17-todos-los-pasos-en-orden)
18. [Resumen](#18-resumen)

---

## Empieza aquí: la apuesta

**Volt: tú escribes lo que nunca debe pasar y el lenguaje busca cómo hacer que pase.**

Si solo haces una cosa de este documento, haz esta. Todo lo demás espera. No garantiza la fama, pero es lo más fácil de enseñar, probar y contar.

### Plan de 8 semanas (desde el 4 de enero de 2027)

| Semanas | Haces | Hecho cuando… |
|---|---|---|
| 1 | Enseñas la [demo del carrito](https://claude.ai/artifact/1Hn5hrdRUiMf7JLbvWsxza) a 5 programadores (compártela antes) | Al menos 2 quieren probarlo en su código |
| 2–4 | `invariant` en Volt, con rollback provisional (copiar el estado) | El carrito revierte la acción |
| 5–6 | `volt break` con secuencias al azar y reducción del fallo | Encuentra el fallo del carrito sin ayuda |
| 7 | Playground con el ejemplo cargado | Un desconocido lo usa sin instalar nada |
| 8 | Publicas vídeo y artículo | Está publicado y respondes a todos |

Si en la semana 1 no hay interés, cambia el ejemplo y repite antes de programar. Si el plan se retrasa, recorta el playground antes que la calidad de `volt break`.

### Vídeo de 45 segundos

| Segundos | Se ve | Se dice |
|---|---|---|
| 0–10 | Un carrito normal | "Este carrito puede acabar debiéndote dinero. ¿Ves cómo?" |
| 10–20 | Se escribe `invariant total >= 0` | "Escribo lo que nunca debe pasar." |
| 20–35 | `volt break` muestra 3 pasos | "No he escrito ningún test." |
| 35–45 | El fallo se revierte y aparece el enlace | "Rómpelo tú." |

### Para publicar (en inglés, cuando `volt break` funcione de verdad)

**Título:** *Show HN: Volt – declare what must never happen, and the compiler tries to make it happen*

> I'm building Volt, a small UI language that compiles to WebAssembly. You declare invariants such as `total >= 0`. A violating event is rolled back, and `volt break` searches for the steps that trigger it, with no tests written. It is early and has clear limits: it only checks what you declare, and finding no failure does not prove there is none. Try to break the example, and tell me where the idea falls apart.

### Reglas

- No publiques que Volt hace algo hasta que lo haga.
- No digas "el primero": hay antecedentes (sección 4 bis).
- Mide **cuánta gente lo prueba en su propio código**, no los "me gusta".

---

## Cambios de esta revisión

Fallos de diseño y de planificación corregidos. Conviene leerlos antes que nada.

| # | Problema detectado | Corrección |
|---|---|---|
| R1 | **I8 no era seguro:** si el tercero sirve su propio `.js`, ese script tiene acceso a toda la página, diga lo que diga el `.wasm`. | El puente lo sirve la web anfitriona; el tercero solo entrega el `.wasm`. |
| R2 | I1 (Fase 1) dependía de I3 (Fase 3). | Un I3 mínimo pasa a la Fase 1. |
| R3 | El recolector (I2) mueve objetos y rompería las direcciones guardadas para deshacer (I5). | El historial es raíz del recolector y sus direcciones se reubican. |
| R4 | El rollback no podía deshacer peticiones de red ya enviadas, y `await` no tenía semántica transaccional. | Los efectos se encolan y cada tramo entre `await` es una transacción. |
| R5 | `Option`/`Result` (Fase 1) necesitaban `enum` y `match` (Fase 2). El interop con JS llegaba en la Fase 5. | `enum`/`match` pasan a la Fase 1 y `extern fn` a la Fase 2. |
| R6 | "Listas sin diff" figuraba como algo que nadie tiene. Solid y Svelte ya actualizan propiedades de forma muy fina. | I4 baja a 🟡 y se compara midiendo. |
| R7 | No había plan de estilos, rutas ni tests de apps. | Añadidos a la Fase 2 y a las condiciones. |
| R8 | El primer contacto con usuarios llegaba tras más de un año. | Nuevo prototipo público (Fase 0.5) con criterios de continuar o parar. |

---

## 0. Expectativas honestas

Nadie puede garantizar que un lenguaje se haga famoso. Rust, Go, TypeScript, Svelte o Elm tardaron entre 3 y 10 años, y casi todos tuvieron detrás al menos una persona a tiempo completo (y a menudo una empresa).

Tampoco es realista "dejar en evidencia a todos los lenguajes". Ningún lenguaje gana en todo. Los que triunfan **ganan claramente en un terreno concreto y medible**, y lo demuestran con pruebas que cualquiera puede repetir:

| Lenguaje | Terreno en el que ganó |
|---|---|
| Elm | "Cero errores en tiempo de ejecución" en el frontend |
| Svelte | "Escribe menos código; el compilador hace el trabajo" |
| SolidJS | El más rápido en el benchmark estándar de frameworks |
| Gleam | Tipos estáticos + mensajes de error amables sobre la BEAM (Erlang) |
| TypeScript | Tipos sobre JavaScript sin abandonar JavaScript |
| Rust | Seguridad de memoria sin recolector de basura |

**Este documento define el terreno en el que Volt puede ganar de verdad** —una arquitectura de "eventos atómicos" que da gratis funciones que otros no tienen (deshacer, reproducir errores, recuperarse de fallos, widgets auditables)— y los pasos para construirla y demostrarla.

> [!IMPORTANT]
> Cada afirmación de este documento sobre rendimiento o tamaño es un **objetivo a medir**, no un resultado. La regla del proyecto es: **no se publica ninguna cifra que no se pueda reproducir con un comando**.

---

## 1. Estado actual del proyecto

### 1.1 Qué hay hoy

| Componente | Archivo | Líneas |
|---|---|---|
| Lexer + formato de errores | `src/lexer.mjs` | 156 |
| Parser | `src/parser.mjs` | 484 |
| Analizador / tipos / reactividad | `src/analyzer.mjs` | 729 |
| Emisor de binario Wasm | `src/wasm.mjs` | 1.070 |
| Puente navegador | `runtime/volt-bridge.mjs` | 170 |
| CLI | `bin/volt.mjs` | 61 |
| Tests y benchmark | `test/run.mjs` | 309 |

- **Lenguaje:** `i32`, `f64`, `bool`, `str`, `List<T>`, `struct`, `fn` con retorno, `component` (se expanden al compilar), `view` con `if` y `for`.
- **Eventos:** `on_click`, `on_click=fn(arg)`, `on_change=fn(arg)`, `on_input`, `on_submit`; atributos reactivos (`value={x}`, `checked={x}`).
- **Reactividad:** grafo de dependencias en compilación + agrupación (batching) de actualizaciones al final de cada función.
- **Salida:** `counter.wasm` = 2.404 bytes, `todo.wasm` = 3.054 bytes, más ~5 KB de puente JS sin minificar.
- **Tooling:** `volt check`, `volt build`, errores con línea, columna y `^`, resaltado de sintaxis para VS Code.

### 1.2 Deuda técnica conocida

| # | Problema | Por qué importa | Se resuelve en |
|---|---|---|---|
| D1 | **La arena nunca libera memoria.** Cada tecla, cada `str + str` y cada `struct` reserva memoria para siempre. | En una app abierta durante horas es una fuga. Decir "sin GC" ahora mismo es engañoso. | I2 (Fase 1) |
| D2 | **El benchmark de "247x" no es justo.** Volt hace 100.000 sumas y 3 escrituras en el DOM; el lado JS construye 100.000 árboles VDOM. | Un JS sencillo con el mismo batching sería igual de rápido. Publicarlo así desacredita el proyecto. | Fase 0 |
| D3 | **`for` vuelve a crear la lista entera** en cada cambio. | Con listas grandes es más lento que React o Solid. | I4 (Fase 3) |
| D4 | **`nodes[]` del puente crece para siempre**; `clear_for_slot` usa `indexOf` (O(n)). | Fuga en JS y pérdida de rendimiento. | Fase 1 |
| D5 | **Sin comprobación de límites** en `lista[i]`, `get(i)`, `set(i)`. | Lee/escribe memoria basura en silencio. | Fase 0 |
| D6 | **`if` en `view` solo usa `display:none`.** | Lo oculto sigue existiendo y ocupando memoria. | Fase 1 |
| D7 | **División entre cero**: *trap* de Wasm sin mensaje útil. | Mala depuración. | Fase 0 |
| D8 | Sin `for` anidados, componentes recursivos ni estado local en componentes. | Limita apps reales. | Fase 2 |
| D9 | Una función usada en `view` (`{remaining()}`) **no registra los `state` que lee por dentro**. | La UI puede quedarse desactualizada. | Fase 1 |
| D10 | Modificar un `struct` a través de una variable local (`let t = todos[i]; t.done = true`) **no actualiza la UI**. | Agujero de reactividad. | Fase 1 |
| D11 | El nombre "Volt" ya lo usan otros proyectos. | Marca, búsquedas, npm. | Fase 0 |

---

## 2. Lecciones de los lenguajes que lo consiguieron

Patrones comunes de Svelte, SolidJS, Elm, Gleam, TypeScript y Rust:

1. **Un superpoder único que se explica en una frase.** No vale "como X pero algo mejor".
2. **Un momento "¡ajá!" en 20 líneas.** El desarrollador lo prueba y piensa: "lo demás ahora me parece roto".
3. **Caballo de Troya:** compilan a algo que ya existe (JS, BEAM, Wasm) y **se integran con el ecosistema existente**. Elm sufrió por poner trabas al interop con JS.
4. **Mensajes de error excelentes.** Elm y Gleam los usan como herramienta de marketing.
5. **Pruebas públicas y reproducibles.** Solid creció ganando en el benchmark estándar, no con números propios.
6. **Difusión mediante charlas y artículos técnicos profundos.** Por ejemplo, "Rethinking Reactivity" de Rich Harris.
7. **Adopción de abajo arriba:** proyecto personal → herramienta interna → producción.
8. **Constancia y estabilidad:** versión 1.0 con promesa de no romper el código de los usuarios.

---

## 3. La idea central: eventos atómicos

La mayoría de frameworks ejecutan código de UI que puede tocar el DOM, la memoria y la red en cualquier momento. Volt puede imponer una regla mucho más estricta, y de esa regla salen casi todas sus innovaciones:

> **Regla de los eventos atómicos:** todo el código Volt se ejecuta *solo* como respuesta a un evento (clic, tecla, timer, respuesta de red). Cada evento se ejecuta completo, como una transacción, y **no toca el DOM directamente**: escribe sus cambios en un búfer. Al terminar, el runtime aplica el búfer al DOM de una vez.

Volt ya está cerca de esto: los únicos puntos de entrada son funciones exportadas que llama el puente JS, y ya agrupa las actualizaciones al final de cada función.

### Qué ocurre en cada evento

```mermaid
sequenceDiagram
    participant U as Usuario
    participant B as Puente JS
    participant W as Volt Wasm
    participant D as DOM
    U->>B: clic / tecla / timer
    B->>W: evento + datos (se registran en el log)
    W->>W: ejecuta la lógica (journal de escrituras)
    W->>W: escribe comandos DOM en un búfer de memoria
    alt el evento termina bien
        W->>W: recolecta basura (pila vacía, raíces = state)
        W->>W: guarda punto de deshacer (opcional)
        W->>B: fin del evento
        B->>D: aplica el búfer completo de una vez
    else panic (índice fuera de rango, división por cero...)
        W->>W: deshace el journal (estado como antes del evento)
        W->>B: error con mensaje y línea del .volt
        B->>D: no toca el DOM (el búfer se descarta)
    end
```

### Por qué esta regla es tan potente

| Gracias a… | …Volt obtiene casi gratis |
|---|---|
| La pila Wasm está vacía al final de cada evento | Recolección de basura sin escanear la pila (I2) |
| El DOM solo se toca al final | Un único cruce Wasm↔JS por evento (I3) y DOM nunca a medias (I1) |
| Se registra qué se escribe en memoria durante el evento | Recuperación ante errores (I1), deshacer/rehacer (I5) |
| Todo lo no determinista entra por imports declarados | Reproducir sesiones exactas (I6), manifiesto de capacidades (I8) |
| El estado vive en memoria lineal con tipos conocidos | Snapshots en compilación (I7), persistencia tipada (I10) |

```mermaid
flowchart TD
    EA["Eventos atómicos"] --> I1["I1 Eventos transaccionales"]
    EA --> I2["I2 Memoria por eventos"]
    EA --> I3["I3 Búfer de comandos DOM"]
    I3 --> I4["I4 Listas sin diff"]
    I1 --> I5["I5 Deshacer y rehacer nativo"]
    I2 --> I5
    I2 --> I7["I7 Arranque instantáneo"]
    I2 --> I10["I10 Persistencia tipada"]
    EA --> I6["I6 Replay de sesiones"]
    EA --> I8["I8 Manifiesto de capacidades"]
    I8 --> I9["I9 Presupuestos garantizados"]
    EA --> I11["I11 Workers con pureza verificada"]
    EA --> I12["I12 Reactividad explicable"]
    EA --> I13["I13 Diseñado para IA"]
```

---

### Efectos externos y `async`: las reglas que faltaban

1. **Ningún efecto sale durante el evento.** Red, almacenamiento, notificaciones y llamadas `extern` se encolan junto a los cambios del DOM y solo se ejecutan si el evento termina bien.
2. **Lo ya enviado no se deshace.** `undo()` (I5) restaura el estado local, no el servidor. Las acciones con efectos remotos deben declarar su acción compensatoria o marcarse como no deshacibles.
3. **Cada tramo entre `await` es una transacción.** Si falla el segundo tramo, el primero ya está confirmado. El lenguaje debe dejarlo visible.
4. **No se cruzan índices ni referencias mutables a través de `await`.** La lista puede haber cambiado: se usan identificadores estables y el compilador lo exige.
5. **Respuestas fuera de orden y cancelación.** Definir qué pasa si el usuario pulsa dos veces, si llega antes la segunda respuesta o si el componente ya no existe.
6. **La recuperación se hace desde fuera.** Un *trap* de Wasm aborta la llamada: el puente lo captura y llama a una función exportada de rollback, que también restaura la pila sombra y demás globales.

## 4. Las 13 innovaciones de Volt

Cada innovación incluye: qué es, cómo se escribiría, cómo funciona técnicamente, **qué existe ya (honestamente)**, por qué es útil y cómo se valida.

Niveles de novedad usados:
- 🟢 **Novedoso:** no se conoce un equivalente directo en lenguajes/frameworks de UI web.
- 🟡 **Combinación nueva:** existen piezas parecidas en otros sitios, pero no integradas así en un lenguaje de UI.
- ⚪ **Conocido, bien ejecutado:** existe en otros proyectos; aporta valor porque Volt lo integra de serie.

> [!NOTE]
> Los niveles de novedad reflejan una revisión del estado del arte a fecha de redacción. Antes de publicar cualquier afirmación de "primero en…", hay que volver a comprobarla.

---

### I1. Eventos transaccionales: los errores no rompen la app 🟡

**Qué es:** si un evento falla a mitad (índice fuera de rango, división por cero, presupuesto excedido), **el estado vuelve exactamente a como estaba antes del evento**, el DOM no se toca y se muestra un error claro. La app sigue funcionando.

```volt
fn mark_done(idx: i32) {
    todos[idx].done = true      // si idx no existe → panic
    stats.completed = stats.completed + 1
}
// Si idx es inválido: ni todos ni stats cambian, el DOM no se toca,
// y en consola aparece: "Volt panic en todo.volt:2 — índice 7 fuera de rango (longitud 3)".
```

**Cómo funciona:**
- El compilador conoce **todas** las escrituras a memoria persistente (`state`, campos de `struct`, elementos de listas). Antes de cada una emite una entrada en un *journal* (dirección + valor antiguo).
- Las reservas nuevas no hace falta deshacerlas: basta con restaurar el puntero de la arena.
- Si hay *panic*: se recorre el journal al revés, se restaura el puntero de la arena y se descarta el búfer DOM (I3).
- Si el evento termina bien: el journal se vacía (o se conserva para I5).

**Qué existe ya:** las transacciones de base de datos y la memoria transaccional por software (STM, por ejemplo en Haskell o Clojure). En UI, React tiene *error boundaries*, pero solo evitan que se rompa el árbol visual: **no deshacen el estado**.

**Por qué es útil:** en apps reales, un error en un evento suele dejar el estado a medias y la app en un estado imposible. Con Volt, el peor caso es "este clic no hizo nada y se informó del error".

**Coste estimado:** una escritura extra al journal por cada escritura persistente. Objetivo: < 10 % de sobrecoste en benchmarks.

**Validación:** test con 10.000 eventos aleatorios, el 10 % con *panic* provocado; tras cada *panic*, el estado y el DOM deben ser idénticos byte a byte al anterior.

**Esfuerzo:** 3–4 semanas. **Fase:** 1.

---

### I2. Memoria por eventos: recolección precisa solo entre eventos 🟡

**Qué es:** un recolector de basura que **solo actúa entre eventos**, cuando no hay ninguna función Volt ejecutándose. Nunca interrumpe un evento a mitad, no necesita escanear la pila y no añade información de tipos en tiempo de ejecución.

**Cómo funciona:**
- Al acabar un evento, las únicas raíces vivas son las variables `state` (las variables locales ya no existen).
- Como los tipos son estáticos, el compilador genera una función de copia por tipo: `__gc_copy_str`, `__gc_copy_List_Todo`, `__gc_copy_Todo`…
- **Copia entre dos regiones (semiespacios) que se alternan:** lo vivo se copia de forma compacta, lo muerto desaparece. Cada objeto tiene una cabecera pequeña (tamaño + puntero de reenvío) para conservar las referencias compartidas.
- Solo se ejecuta si la memoria usada desde la última recolección supera un umbral (por ejemplo, el doble de lo que quedó vivo + 64 KB).
- Los strings estáticos (en la sección de datos del `.wasm`) nunca se copian.

**Consecuencias importantes:**
- La pausa depende **solo de lo vivo**, no de lo que se generó. En un widget típico (decenas de KB vivos) se espera que esté por debajo de 1 ms. **Hay que medirlo.**
- Tras cada recolección la memoria queda compacta, lo que abarata los snapshots (I5, I7, I10).
- **Limitación:** un evento con un bucle enorme que reserve mucha memoria no libera nada hasta terminar. Mitigación futura: permitir recolectar en puntos seguros de bucles largos guardando las variables locales con punteros en una pila sombra.

**Qué existe ya:** recolectores por regiones, heaps por proceso en Erlang, arenas "por petición" en servidores. Lo nuevo es aplicarlo a eventos de UI, con funciones de copia generadas por el compilador para cada tipo.

**Alternativa evaluada:** WasmGC (Chrome 119+, Firefox 120+, Safari 18.2+). Es más sencillo, pero se pierde el control del layout de memoria que necesitan I1, I5, I7 e I10. Se puede ofrecer como objetivo de compilación alternativo en el futuro.

**Validación:** 1.000.000 de eventos `on_input` → memoria Wasm estable (±5 %) y pausa p99 < 1 ms con 100 KB vivos.

**Esfuerzo:** 4–6 semanas. **Fase:** 1.

---

### I3. Búfer de comandos DOM: un solo cruce Wasm↔JS por evento 🟡

**Qué es:** Wasm no llama al DOM operación a operación. Escribe los cambios como bytes en un búfer de su memoria (`CREATE_EL`, `SET_TEXT`, `INSERT`, `REMOVE`…) y, al final del evento, el puente JS los aplica todos en un bucle muy pequeño.

**Por qué importa:** el coste real de usar Wasm para UI son los **cruces Wasm↔JS**. Hoy, Volt hace un cruce por cada operación. Con el búfer: **uno por evento**.

**Detalles:**
- Los strings del búfer se pasan como puntero + longitud. El puente aún debe convertirlos en strings de JS, y ese coste hay que medirlo.
- Es requisito de I1: si el evento falla, el búfer se descarta y el DOM nunca queda a medias.
- Opción `flush: frame`: acumular varios eventos y aplicar una sola vez por `requestAnimationFrame` (útil en eventos muy frecuentes como `mousemove`).

**Qué existe ya:** técnicas parecidas en proyectos Rust/Wasm (por ejemplo, Sledgehammer, ligado a Dioxus) y en motores de juegos (*command buffers* de GPU). Lo nuevo es que el compilador genere los comandos directamente desde la vista.

**Validación:** contar cruces Wasm↔JS por evento (objetivo: 1) y comparar el tiempo con la versión actual en js-framework-benchmark.

**Esfuerzo:** 3–4 semanas. **Fase:** 3.

---

### I4. Listas sin diff: cada mutación se traduce a una operación DOM exacta 🟡

**Qué es:** cuando haces `todos.push(x)`, `todos.remove(i)` o `todos[i].done = true`, el compilador **ya sabe qué fila cambia**. En vez de comparar listas (lo que hacen React, Svelte o Solid), emite directamente "insertar fila al final", "borrar fila i" o "volver a pintar fila i".

```volt
todos.push(Todo { text: draft, done: false })   // → 1 operación: insertar fila n
todos.remove(idx)                                // → 1 operación: borrar fila idx
todos[idx].done = !todos[idx].done               // → 1 operación: repintar fila idx
todos = cargar_desde_servidor()                  // → reasignación completa: reconciliación con clave
```

**Cómo funciona:**
- El analizador determina, para cada `for` de la vista, de qué lista depende y qué otros `state` lee cada fila.
- Cada mutación de lista emite la operación de fila correspondiente en el búfer (I3), sin pasar por el sincronizado completo.
- Los manejadores que usan el índice (`on_click=remove_todo(idx)`) calculan el índice actual de la fila al hacer clic, así que no hay que repintar las filas siguientes tras un `remove`.
- Si se reasigna la lista entera (`todos = ...`), se usa reconciliación con clave (`for item in todos key item.id`) con el algoritmo de la subsecuencia creciente más larga, como Solid o Inferno.

**Límite:** si las filas dependen de otro estado (un filtro, un orden, la selección), cambiarlo obliga a revisar varias filas. "Exactamente una operación" vale para mutaciones directas de la lista.

**Qué existe ya:** Solid (2.0 estable, con *stores* de grano fino) y Svelte 5 ya actualizan una propiedad sin repintar la lista. La ventaja de Volt, si existe, hay que demostrarla midiendo. Además, Knockout.js mapeaba cambios de `observableArray` a operaciones DOM **en tiempo de ejecución**. Svelte y Solid reconcilian con clave. La apuesta propia es hacerlo **en compilación y sin observadores en runtime**.

**Validación:** en js-framework-benchmark, las operaciones "añadir 1.000 filas", "actualizar cada 10ª", "borrar fila" y "seleccionar" deben quedar entre las implementaciones más rápidas del listado *keyed*.

**Esfuerzo:** 3–5 semanas. **Fase:** 3.

---

### I5. Deshacer/rehacer nativo en una línea 🟡

**Qué es:** cualquier app Volt puede tener Ctrl+Z / Ctrl+Y para el usuario final con una declaración:

```volt
history limit 100

view {
    button(on_click=undo, disabled={!can_undo()}) { "Deshacer" }
    button(on_click=redo, disabled={!can_redo()}) { "Rehacer" }
}
```

**Cómo funciona:**
- Se reutiliza el journal de I1: en vez de borrarlo al acabar el evento, se guarda (hasta `limit` eventos).
- `undo()` aplica el journal al revés; `redo()` lo vuelve a aplicar hacia delante.
- Como I2 mueve objetos al compactar, el historial es **raíz del recolector** (un objeto borrado sigue vivo mientras se pueda deshacer su borrado) y en cada recolección se **reubican las direcciones y los punteros** guardados en los journals. Alternativa a prototipar: guardar operaciones inversas lógicas (ruta del campo + valor) en lugar de direcciones.
- Probar expresamente la secuencia borrar → recolectar → deshacer.
- Tras deshacer, el runtime repinta los slots afectados.
- Se puede excluir estado de la historia: `state draft: str = "" no_history`.

**Qué existe ya:** el depurador "time-travel" de Elm (reproduce mensajes) y Redux DevTools. Ambos son herramientas de desarrollo y requieren arquitectura específica. En Volt es una **función de producto para el usuario final**, sin escribir código de deshacer.

**Por qué es útil:** editores, formularios largos, herramientas de diseño, hojas de cálculo… Implementar deshacer bien suele llevar semanas.

**Validación:** el Todo app con `history limit 100`: 100 operaciones aleatorias → 100 `undo()` → el estado es idéntico byte a byte al inicial.

**Esfuerzo:** 2–3 semanas (tras I1 e I2). **Fase:** 4.

---

### I6. Replay de sesiones: informes de errores que se reproducen solos 🟡

**Qué es:** el usuario pulsa "Informar de un error" y se genera un archivo `.voltreplay` pequeño. El desarrollador lo abre y **ve exactamente la misma sesión, paso a paso**, hasta el fallo.

**Cómo funciona:**
- Por la regla de eventos atómicos, todo lo no determinista entra por imports: eventos del usuario, texto escrito, respuestas de `fetch`, la hora, números aleatorios.
- El puente registra esas entradas (no la memoria completa). Con el snapshot inicial y el log, la ejecución es **determinista** y se puede reproducir.
- `volt replay sesion.voltreplay` la reproduce en Node o en el navegador, con avance paso a paso y la posibilidad de inspeccionar el estado tras cada evento.
- **Privacidad:** los campos `sensitive` no se graban. Se sustituyen por valores ficticios que conserven longitud y formato, y el replay se marca como **aproximado** si la lógica depende de ellos. El snapshot inicial también debe filtrarse.
- Cada `.voltreplay` guarda el *hash* del `.wasm`: solo se reproduce exactamente con la misma compilación.

**Qué existe ya:** Replay.io (graba navegadores enteros), rr (Linux, programas nativos) y LogRocket (graba el DOM, no permite reejecutar la lógica). La diferencia de Volt es que la frontera de no-determinismo es diminuta (la tabla de imports), así que los archivos son de KB y la reproducción es exacta.

**Validación:** grabar 1.000 eventos aleatorios, reproducir y comparar el estado final byte a byte; tamaño del archivo < 50 KB por cada 1.000 eventos típicos.

**Esfuerzo:** 3–4 semanas. **Fase:** 4.

---

### I7. Arranque instantáneo: snapshot en compilación, sin hidratación 🟡

**Qué es:** en `volt build`, el compilador **ejecuta la inicialización de la app** (crear listas, estado inicial, primer render) y guarda el resultado:
1. La memoria resultante, dentro de la sección de datos del `.wasm`.
2. El HTML del primer render, para incrustarlo en la página.

En el navegador, la app **no se vuelve a inicializar ni a renderizar**: se "engancha" a los nodos HTML existentes y está lista.

**Cómo funciona:**
- El compilador ejecuta `__volt_init` en Node con un DOM simulado y vuelca la memoria (compactada por I2).
- El puente recorre el HTML pre-renderizado en el mismo orden en que se crearon los nodos y los asocia a sus IDs.
- No hay "hidratación" (volver a ejecutar componentes para comprobar que el HTML coincide).

**Caso a resolver:** con estado persistido (I10), el HTML pre-renderizado muestra el estado inicial y no los datos del usuario. Hay que evitar el parpadeo y definir cómo se restaura.

**Qué existe ya:** Wizer (pre-inicialización de módulos Wasm en compilación, Bytecode Alliance), la "resumability" de Qwik (JS) y las islas de Astro. Lo nuevo es la combinación: snapshot de memoria Wasm + HTML pre-renderizado + enganche sin reejecutar nada.

**Validación:** tiempo hasta interactivo frente a la misma app sin snapshot y frente a SvelteKit/Qwik en un móvil de gama media simulado (Lighthouse). Objetivo: interactivo en el mismo frame en que se pinta el HTML.

**Esfuerzo:** 3–4 semanas. **Fase:** 3.

---

### I8. Widgets con manifiesto de capacidades: componentes de terceros en los que se puede confiar 🟢

**Qué es:** un widget Volt declara exactamente qué puede hacer. El compilador lo hace cumplir y cualquiera puede comprobarlo.

```volt
widget PaymentButton {
    uses network("https://api.pagos.com")
    uses storage(prefix: "pay_")
    // sin "uses": no puede hacer red, ni leer cookies, ni tocar nada fuera de su caja
}
```

```html
<!-- La web anfitriona decide qué permite -->
<!-- El puente es TUYO (o de una copia fijada con integrity) -->
<script src="/vendor/volt-bridge.js"></script>
<volt-widget src="https://tercero.example/payment-button.wasm"
             allow="network:api.pagos.com storage"></volt-widget>
```

**Cómo funciona (defensa en tres capas):**
1. **Compilación:** usar `fetch` hacia un dominio no declarado es un error de compilación. El `.wasm` solo importa las funciones del puente correspondientes a las capacidades declaradas.
2. **Verificación pública:** `WebAssembly.Module.imports(modulo)` muestra exactamente qué puede hacer el widget. `volt audit widget.wasm` genera un informe legible.
3. **Ejecución:** el puente solo da al widget acceso a los nodos de **su propia raíz**, comprueba las URLs contra la lista permitida y bloquea elementos y atributos peligrosos (`<script>`, `<iframe>`, `on*=`, `href="javascript:..."`). Si la web anfitriona no concede lo que pide el manifiesto, el widget no se monta.

**Condición imprescindible:** nunca se ejecuta JavaScript del tercero. Un `<script>` suyo anularía las tres capas, porque la auditoría del `.wasm` no dice nada de ese script.

**Además hay que cerrar:**
- Fugas por URL: `img src`, `href`, `action` y `url()` en CSS deben pasar por la lista permitida.
- Engaño visual: el widget no puede pintar fuera de su caja (`position: fixed`, capas superpuestas).
- `extern fn` es una puerta de salida: solo con funciones que la web anfitriona apruebe.
- Abuso de recursos: un bucle infinito bloquea la página si el widget corre en el hilo principal.

**Lo que NO protege:** al widget frente a la web anfitriona, que puede leer su DOM. Para datos de tarjeta se sigue necesitando un iframe de otro origen.

**Qué existe ya:** LavaMoat (políticas de capacidades para paquetes JS con SES/Compartments), los permisos de Deno, `<iframe sandbox>` y las capacidades de WASI. Lo nuevo es **un lenguaje de UI donde el manifiesto forma parte del código, lo verifica el compilador y se puede auditar inspeccionando el binario**, sin el peso ni las limitaciones de un iframe.

**Por qué es útil:** widgets de pago, chats de soporte, anuncios, formularios embebidos, mapas… Hoy, meter un script de terceros en tu web le da acceso a todo (cookies, formularios, otros scripts). Es un problema real de seguridad (ataques de cadena de suministro, *skimming* de tarjetas).

**Validación:** batería de pruebas de seguridad: un widget malicioso intenta leer `document.cookie`, inyectar `<script>`, salir de su raíz o llamar a un dominio no declarado → todo debe fallar. Revisión externa por alguien con experiencia en seguridad antes de anunciarlo.

**Esfuerzo:** 4–6 semanas. **Fase:** 5.

---

### I9. Presupuestos garantizados en compilación ⚪/🟡

**Qué es:** la app declara sus límites y el compilador (o el runtime) los hace cumplir.

```volt
budget {
    wasm_size: 10 KB       // falla el build si el .wasm (brotli) lo supera
    memory: 2 MB           // panic con mensaje claro si se supera (y rollback por I1)
    dom_nodes: 3000        // el puente rechaza crear más nodos
    event_time: 8 ms       // aviso en desarrollo si un evento tarda más
}
```

**Qué existe ya:** las *performance hints* de webpack, `size-limit` o los presupuestos de Lighthouse, todos como herramientas externas. Lo nuevo es que sea **parte del contrato del lenguaje** y que una web anfitriona pueda exigirlo a un widget (I8): `<payment-button max-size="10kb">`.

**Por qué es útil:** el rendimiento se degrada poco a poco, commit a commit. Un presupuesto que rompe el build lo evita.

**Esfuerzo:** 1–2 semanas. **Fase:** 5.

---

### I10. Estado persistente tipado con migraciones comprobadas 🟡

**Qué es:** guardar estado en el navegador sin escribir serialización, y con la garantía de que **un cambio de estructura no rompe los datos guardados de los usuarios**.

```volt
struct Todo { text: str, done: bool, priority: i32 }

persist todos as "todos" version 2

migrate todos 1 -> 2 {
    // en la versión 1, Todo no tenía 'priority'
    priority = 0
}
```

**Cómo funciona:**
- El compilador conoce el layout exacto de cada tipo y genera el serializador.
- Guarda el esquema en un archivo `volt.schema.lock` que se sube al repositorio (sin él, el compilador no sabe cómo era antes). Si cambias `struct Todo` y no subes la versión ni escribes la migración, **es un error de compilación**: `"struct Todo cambió (campo 'priority' añadido): añade 'migrate todos 1 -> 2'"`.
- Se guarda al final de los eventos que modificaron el estado persistido (gracias al análisis de escrituras).

**Qué existe ya:** las migraciones de esquema de Room (Android) o SwiftData (iOS) en móvil, y las de bases de datos. En UI web, se usa `localStorage` a mano o librerías sin verificación del esquema en compilación.

**Esfuerzo:** 2–3 semanas. **Fase:** 4.

---

### I11. Cálculo en segundo plano con pureza verificada ⚪/🟡

**Qué es:** marcar una función como `worker` la ejecuta en un Web Worker. El compilador garantiza que es pura (no toca `state`, DOM ni red), así que no puede haber condiciones de carrera.

```volt
worker fn analizar(muestras: List<f64>) -> Stats {
    // cálculo pesado: no bloquea la UI
}

fn on_cargar() {
    cargando = true
    spawn analizar(datos) then mostrar_stats
}

fn mostrar_stats(s: Stats) {
    stats = s
    cargando = false
}
```

**Cómo funciona:** el mismo `.wasm` se instancia también en un Worker. Los argumentos se copian (o se comparten con `SharedArrayBuffer` cuando la página tiene aislamiento cross-origin). El resultado vuelve como un evento atómico más.

**Qué existe ya:** Comlink, workerize o Partytown (JS). Lo nuevo es la **pureza verificada por el compilador** y el paso de datos tipado automático.

**Por qué es útil:** es justo el nicho donde Wasm gana (cálculo pesado) sin el problema de congelar la interfaz.

**Esfuerzo:** 3–4 semanas. **Fase:** 4.

---

### I12. Reactividad explicable ⚪/🟡

**Qué es:** como el grafo de dependencias se calcula en compilación, Volt puede explicar **antes de ejecutar** qué actualiza cada cosa.

```text
$ volt explain todo.volt --state todos
todos (List<Todo>) — declarado en todo.volt:7
  lo modifican:   add_todo (l.23), toggle_todo (l.30), remove_todo (l.34), clear_all (l.38)
  actualiza:      Badge "Tareas" (l.47) · lista for (l.56) · if vacío (l.52) · botón limpiar (l.70)
  push/remove:    operación de fila directa (sin diff)
  reasignación:   reconciliación con clave
```

Además: `volt explain --html` genera un grafo interactivo, y en modo desarrollo el puente puede resaltar en pantalla los nodos que cambia cada evento.

**Qué existe ya:** React DevTools ("highlight updates") y Solid DevTools (grafo en ejecución). Lo nuevo es que sea **estático, exacto y disponible antes de ejecutar**, útil en revisiones de código y CI.

**Esfuerzo:** 1–2 semanas. **Fase:** 6.

---

### I13. Diseñado para programar con IA ⚪/🟡

**Qué es:** en 2026, buena parte del código lo escriben o revisan asistentes de IA. Volt puede optimizarse para eso desde el principio:

- **Errores estructurados:** `volt check --json` devuelve código de error (`V0123`), rango exacto y una **corrección sugerida aplicable** (edición de texto).
- **`volt fix`** aplica automáticamente las correcciones seguras.
- **Especificación compacta** (objetivo: < 25 páginas) que cabe entera en el contexto de un modelo.
- **Una sola forma de hacer cada cosa** + formateador obligatorio = código predecible.
- **Garantías fuertes** (tipos, sin null, límites comprobados, I1): el código generado por IA, si compila, falla mucho menos y nunca deja el estado corrupto.

**Qué existe ya:** los errores de Rust y Elm, las *code actions* del LSP de TypeScript. Lo nuevo es el enfoque explícito y medido.

**Validación (medible):** banco de 50 tareas de UI. Medir qué porcentaje produce un modelo de IA que compila y pasa los tests al primer intento y tras un ciclo `volt check --json` → corrección, comparado con las mismas tareas en TypeScript + React.

**Esfuerzo:** 2–3 semanas (sobre el LSP). **Fase:** 6.

---

### Resumen de innovaciones

| # | Innovación | Novedad | Depende de | Fase | Esfuerzo |
|---|---|---|---|---|---|
| I1 | Eventos transaccionales | 🟡 | I3 mínimo (para el DOM) | 1 | 3–4 sem |
| I2 | Memoria por eventos | 🟡 | — | 1 | 4–6 sem |
| I3 | Búfer de comandos DOM | 🟡 | — | 1 (mínimo) y 3 | 3–4 sem |
| I4 | Listas sin diff | 🟡 | I3 | 3 | 3–5 sem |
| I5 | Deshacer/rehacer nativo | 🟡 | I1, I2 | 4 | 2–3 sem |
| I6 | Replay de sesiones | 🟡 | Eventos atómicos | 4 | 3–4 sem |
| I7 | Arranque instantáneo | 🟡 | I2 | 3 | 3–4 sem |
| I8 | Manifiesto de capacidades | 🟢 | Web Components | 5 | 4–6 sem |
| I9 | Presupuestos garantizados | ⚪/🟡 | I8 | 5 | 1–2 sem |
| I10 | Persistencia tipada | 🟡 | I2 | 4 | 2–3 sem |
| I11 | Workers con pureza verificada | ⚪/🟡 | — | 4 | 3–4 sem |
| I12 | Reactividad explicable | ⚪/🟡 | — | 6 | 1–2 sem |
| I13 | Diseñado para IA | ⚪/🟡 | LSP | 6 | 2–3 sem |

---

## 4 bis. Segunda ola: la app que se defiende sola

> **Declara lo que siempre debe ser cierto. Volt lo hace cumplir, intenta romperlo y te enseña cómo.**

Ninguna de estas ideas nace de la nada: todas tienen antecedentes, y otros pueden imitarlas con librerías. La ventaja que puede tener Volt es ofrecerlas **sin configuración y conectadas entre sí**.

### I14. Invariantes: reglas que la app no puede incumplir 🟡

```volt
invariant "el saldo nunca es negativo"  saldo >= 0
invariant "sin ids repetidos"           unique(todos, id)
invariant "carrito acotado"             len(carrito) <= 50
```

- Se comprueban al final de cada evento, solo las que leen algo que ha cambiado. Si una falla, **rollback** (I1) y mensaje para el usuario.
- Amplía la protección de I1: cubre también los errores de lógica **que hayas declarado**.
- Se aplican al estado confirmado, no a borradores de formulario. El estado inicial y las migraciones también deben cumplirlas.
- **Antecedentes:** contratos de Eiffel, restricciones `CHECK` de bases de datos, Dafny.
- **Riesgo:** una regla sobre una lista grande cuesta O(n) por evento. Medirlo.
- **Esfuerzo:** 2–3 semanas tras I1.

### I15. `volt break`: el compilador ataca tu app 🟡

El compilador conoce todos los eventos y los tipos de sus argumentos, así que puede generar miles de secuencias de acciones sin que escribas un test. Salida ilustrativa:

```text
$ volt break tienda.volt
✗ Invariante "total >= 0" rota en 3 pasos:
  1. add_item(10)
  2. apply_coupon("MENOS8")
  3. remove_item(0)
  Guardado en fallo-001.voltreplay
```

- Reduce cada fallo a la secuencia más corta que encuentre.
- Respeta botones deshabilitados y condiciones de la vista, para no dar falsos positivos.
- No demuestra que no haya fallos: solo encuentra algunos.
- **Antecedentes:** QuickCheck, *property-based testing* con estado (ya aplicado a interfaces en Om Next).
- **Esfuerzo:** 3–4 semanas, con un formato básico de grabación.

### I16. Red hostil simulada 🟡

Como la red entra por imports, `volt break --network chaos` puede retrasar, desordenar, duplicar y cortar respuestas de forma reproducible. Caza el doble clic que cobra dos veces y la respuesta vieja que pisa a la nueva.

- **Antecedentes:** simulación determinista (FoundationDB, Antithesis).
- **Esfuerzo:** 2–3 semanas tras I15.

### I17. `preview`: ver las consecuencias antes de hacerlo 🟡

```volt
let cambios = preview borrar_completadas()
confirm("Se borrarán {cambios.removed(todos)} tareas")
```

- Ejecuta el evento, anota las diferencias y hace rollback. No sale ningún efecto externo.
- La hora y los números aleatorios usados deben repetirse al confirmar, y si el estado cambió entretanto hay que recalcular.
- **Antecedentes:** el *dry run* de muchas herramientas y los parches de Immer.
- **Esfuerzo:** 1–2 semanas tras I1.

### I18. Apps listas para agentes de IA 🟡

```volt
agent action add_item(name: str, qty: i32) "Añade un producto al carrito"
agent action vaciar() confirm "Vacía el carrito"
```

- El compilador genera las herramientas **WebMCP** con su esquema a partir de los tipos. WebMCP es un estándar propuesto, en prueba en Chrome, y puede cambiar.
- Cada acción del agente pasa por la misma transacción: invariantes, `preview` para confirmar y deshacer.
- Solo se exponen las acciones marcadas. Lo irreversible exige confirmación humana, porque un agente puede ser engañado con instrucciones maliciosas.
- **Esfuerzo:** 2–3 semanas. Es la ventana de oportunidad más clara ahora mismo.

### I19. Tus usuarios como batería de tests 🟡

`volt replay --compare sesiones/` ejecuta sesiones grabadas contra la versión nueva y muestra **dónde cambia el resultado** antes de publicar. Requiere consentimiento y filtrado de datos.

- **Antecedentes:** tests de instantáneas y herramientas que repiten sesiones reales.
- **Esfuerzo:** 2–3 semanas tras I6.

### I20. `volt why`: de dónde salió este valor ⚪/🟡

`volt why fallo.voltreplay total` lista qué eventos cambiaron `total`, con qué valores y en qué línea. El journal ya contiene casi todo.

- **Antecedentes:** depuradores con viaje en el tiempo.
- **Esfuerzo:** 1–2 semanas tras I6.

### I21. Estado compartido: multijugador y sin conexión 🟡

```volt
shared state tablero: List<Tarjeta>
```

- El cliente aplica el evento al momento y envía la **intención** (nombre y argumentos) al servidor, que ejecuta el mismo `.wasm` y decide el orden.
- Si llega algo distinto, el cliente deshace lo pendiente, aplica lo confirmado y repite lo suyo, como el *rollback netcode* de los videojuegos.
- Las invariantes se escriben una vez y se validan también en el servidor.
- Exige identificadores estables, permisos por acción (el cliente no es de fiar) y convivencia de versiones.
- **Antecedentes:** Replicache, Convex, SpacetimeDB, Croquet.
- **Esfuerzo:** 10–16 semanas. Potencialmente lo más potente y, sin duda, lo más caro.

### Qué entra y cuándo

| Momento | Ideas | Motivo |
|---|---|---|
| Lanzamiento | **I14, I15, I17** | Baratas una vez hecho I1 y muy visibles |
| Justo después | I18, I16 | I18 depende de una ventana que puede cerrarse |
| Más adelante | I19, I20 | Necesitan I6 |
| Solo con tracción y ayuda | I21 | Es casi un producto entero |

**Demo estrella:** un carrito con un fallo escondido → una línea de `invariant` → `volt break` encuentra los pasos → el usuario real ya no puede llegar a ese estado.

---

## 5. Comparativa con otros lenguajes y frameworks

> [!WARNING]
> Esta tabla es una **estimación a fecha de redacción** con información pública general. Antes de publicarla hay que verificar cada celda con la documentación actual de cada proyecto, y presentarla con respeto: el objetivo es explicar en qué es distinto Volt, no atacar a nadie.

Leyenda: ✅ sí, de serie · ⚠️ parcial / con librerías / con matices · ❌ no · 🎯 objetivo de Volt (aún no implementado)

| Característica | React | Svelte | SolidJS | Elm | Leptos (Rust) | Qwik | Lit | **Volt (objetivo)** |
|---|---|---|---|---|---|---|---|---|
| Reactividad sin Virtual DOM | ❌ | ✅ | ✅ | ❌ | ✅ | ✅ | ⚠️ | ✅ (hoy) |
| Compila a WebAssembly | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ (hoy) |
| Tipos estáticos sin `null` | ⚠️ (TS) | ⚠️ (TS) | ⚠️ (TS) | ✅ | ✅ | ⚠️ (TS) | ⚠️ (TS) | 🎯 |
| Listas sin diff (I4) | ❌ | ⚠️ | ⚠️ | ❌ | ❌ | ❌ | ❌ | 🎯 |
| Errores sin estado corrupto (I1) | ⚠️ | ❌ | ⚠️ | ✅ (sin excepciones) | ⚠️ | ❌ | ❌ | 🎯 |
| Deshacer/rehacer de serie (I5) | ❌ | ❌ | ❌ | ⚠️ (debugger) | ❌ | ❌ | ❌ | 🎯 |
| Replay exacto de sesiones (I6) | ❌ | ❌ | ❌ | ⚠️ | ❌ | ❌ | ❌ | 🎯 |
| Arranque sin hidratación (I7) | ❌ | ❌ | ❌ | ❌ | ⚠️ | ✅ | ⚠️ | 🎯 |
| Manifiesto de capacidades (I8) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | 🎯 |
| Presupuestos en el lenguaje (I9) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | 🎯 |
| Persistencia con migraciones (I10) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | 🎯 |
| Workers con pureza verificada (I11) | ❌ | ❌ | ❌ | ❌ | ⚠️ | ⚠️ | ❌ | 🎯 |
| Invariantes con rollback (I14) | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | 🎯 |
| Ataque automático sin configurar (I15) | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | 🎯 |
| Herramientas para agentes generadas (I18) | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | 🎯 |
| Web Components | ⚠️ | ✅ | ⚠️ | ⚠️ | ⚠️ | ⚠️ | ✅ | 🎯 |
| Ecosistema y madurez | ✅✅✅ | ✅✅ | ✅ | ✅ | ✅ | ✅ | ✅✅ | ❌ (empieza) |

**Rival a vigilar:** Solid 2.0 ya es estable e incluye acciones con interfaz optimista (que se revierte si fallan) y asincronía integrada. Parte del terreno de "transaccional" se solapa: la web de Volt debe explicar la diferencia (rollback de **todo** el estado ante cualquier *panic*, sin código extra).

**Lectura honesta:** Volt no puede competir en ecosistema ni madurez durante años. Su argumento es un **conjunto de garantías y funciones que ninguno tiene junto**, todas derivadas de una sola regla (eventos atómicos).

---

## 6. Superpoder y posicionamiento

### 6.1 Lo que NO es un superpoder

- **"Más rápido que JS en el DOM."** Falso en general: desde Wasm, todo acceso al DOM pasa por JS.
- **"Reactividad en compilación sin Virtual DOM."** Svelte y Solid ya lo hacen.
- **"Binarios pequeños."** Ayuda, pero Preact o Solid ya ocupan pocos KB.

### 6.2 El superpoder

> **"Volt: un error nunca deja tu interfaz a medias. Cada interacción es una transacción: si algo falla en ejecución, se deshace sola; deshacer, reproducir errores y guardar estado vienen de serie; y sus widgets declaran y cumplen exactamente lo que pueden hacer."**

Versión corta para la portada:

> **"Volt — UI transaccional. Nunca a medias, fácil de revertir, posible de auditar."**

Ojo: la transacción protege de errores de ejecución (*panics*), no de errores de lógica. No prometas "imposible de romper".

**Alternativa a probar contra la anterior:** *"Declara lo que siempre debe ser cierto. Volt lo hace cumplir e intenta romperlo por ti."* Enseña las dos en la Fase 0.5 y quédate con la que se entienda mejor.

### 6.3 Mercados de entrada (en orden)

| Orden | Mercado | Por qué Volt encaja | Innovaciones clave |
|---|---|---|---|
| 1 | **Widgets embebibles de terceros** (pagos, chat, formularios, reservas, anuncios) | Seguridad y tamaño son el problema nº 1 | I8, I9, I1, Web Components |
| 2 | **Herramientas de edición** (editores, diseñadores, formularios largos, configuradores) | Deshacer y no perder datos son críticos | I5, I10, I1 |
| 3 | **Apps internas con cálculo** (dashboards, análisis de datos, simuladores) | Wasm gana en cálculo; la UI no se congela | I11, I4, I6 |
| 4 | **Equipos que programan con IA** | Garantías fuertes + errores accionables | I13, I1 |

Volt **no** debe intentar sustituir a React en webs generales ni en apps de contenido.

---

## 7. Cómo se vería una app en Volt 1.0

Ejemplo que combina las innovaciones (sintaxis propuesta, sujeta a RFC):

```volt
widget TodoWidget {
    uses storage(prefix: "todo_")
    uses network("https://api.mi-empresa.com")
}

budget { wasm_size: 12 KB, memory: 1 MB }

history limit 200

enum Filter { All, Active, Done }

struct Todo { id: i32, text: str, done: bool }

state draft: str = "" no_history
state filter: Filter = Filter.All
state todos: List<Todo> = []
state next_id: i32 = 1

persist todos as "todos" version 1

fn add() {
    if str_len(draft) == 0 { return }
    todos.push(Todo { id: next_id, text: draft, done: false })
    next_id = next_id + 1
    draft = ""
}

fn set_draft(v: str) { draft = v }

fn toggle(idx: i32) {
    todos[idx].done = !todos[idx].done
}

fn visible(t: Todo) -> bool {
    return match filter {
        Filter.All => true,
        Filter.Active => !t.done,
        Filter.Done => t.done
    }
}

fn remaining() -> i32 {
    let n: i32 = 0
    for t in todos { if !t.done { n = n + 1 } }
    return n
}

async fn sync() {
    let r: Result<i32, str> = await post_json("https://api.mi-empresa.com/todos", todos)
    match r {
        Ok(_) => notify("Guardado"),
        Err(e) => notify("Error: {e}")
    }
}

view {
    form(on_submit=add) {
        input(value={draft}, on_input=set_draft, placeholder="¿Qué hay que hacer?")
    }
    ul {
        for (t, idx) in todos key t.id {
            if visible(t) {
                li(class={if t.done { "done" } else { "" }}) {
                    input(type="checkbox", checked={t.done}, on_change=toggle(idx))
                    {t.text}
                }
            }
        }
    }
    footer {
        "{remaining()} pendientes"
        button(on_click=undo, disabled={!can_undo()}) { "Deshacer" }
        button(on_click=sync) { "Sincronizar" }
    }
}
```

Lo que obtiene el desarrollador **sin escribir código extra**: deshacer/rehacer, guardado local con migraciones, recuperación ante errores, un widget auditable con presupuesto garantizado, y listas que se actualizan sin diff.

---

## 8. Las demos "¡ajá!"

Cada demo debe durar menos de 60 segundos en vídeo y poder probarse en el playground.

| # | Demo | Guion | Momento "¡ajá!" |
|---|---|---|---|
| 1 | **Deshacer en una línea** | Todo app normal → añadir `history limit 100` → Ctrl+Z funciona en todo | "¿Ya está? ¿Una línea?" |
| 2 | **El error que no rompe nada** | Botón con un bug (índice inválido) → clic → la app sigue intacta y aparece el error con línea exacta | "En React esto me habría dejado el estado roto" |
| 3 | **El bug que se reproduce solo** | Usuario provoca un fallo → "Informar" → el desarrollador arrastra el `.voltreplay` y ve la sesión paso a paso | "Adiós al 'no puedo reproducirlo'" |
| 4 | **El widget en el que puedes confiar** | Widget intenta leer cookies o llamar a un dominio no declarado → error de compilación; `volt audit` muestra sus permisos | "Por fin puedo meter widgets de terceros sin miedo" |
| 5 | **La UI que no se congela** | Análisis de 2 millones de puntos con `worker fn` frente a JS en el hilo principal, con un contador de FPS | "60 FPS mientras calcula" |
| 6 | **Cero diff** | Lista de 10.000 filas: `push`, `remove`, editar — contador de operaciones DOM en pantalla | "Exactamente 1 operación por cambio" |

---

### 8.1 Cómo "dejar en evidencia" con pruebas y no con adjetivos

Tres retos públicos, con el código de todos los lados publicado y revisado por gente que conozca cada herramienta:

| Reto | Qué se hace | Volt gana si… |
|---|---|---|
| **El botón roto** | Misma app con el mismo fallo inyectado en mitad de una acción | Volt queda intacto sin código de recuperación y las alternativas necesitan escribirlo |
| **Deshacer en todo** | Añadir Ctrl+Z a un editor ya hecho | Volt necesita ≤ 5 líneas y pasa los mismos tests |
| **Reproduce mi bug** | Un tercero entrega un fallo aleatorio | El desarrollador lo reproduce solo con el archivo, 10 de 10 veces |

Invita a los autores y usuarios de otros frameworks a mejorar su versión. Si te ganan, publícalo y corrige: eso da más credibilidad que cualquier eslogan.

---

## 9. Condiciones necesarias (checklist maestro)

Volt debe cumplir **todas** estas condiciones antes del lanzamiento grande.

### A. Superpoder y posicionamiento
- [ ] A1. Frase de una línea (sección 6.2) validada con al menos 10 desarrolladores externos.
- [ ] A2. Las demos 1–4 de la sección 8 funcionando en el playground.
- [ ] A3. Un mercado de entrada concreto con al menos 1 usuario real (sección 6.3).

### B. Corrección y seguridad
- [ ] B1. I2 implementado: memoria estable tras 1.000.000 de eventos.
- [ ] B2. I1 implementado: estado y DOM idénticos tras cualquier *panic*.
- [ ] B3. Límites comprobados en todos los accesos a listas; división entre cero con mensaje.
- [ ] B4. `Option<T>` y `Result<T, E>`; sin `null`.
- [ ] B5. Fuzzing del compilador: 100.000 programas aleatorios válidos producen `.wasm` válido.
- [ ] B6. Especificación del lenguaje publicada (`docs/SPEC.md`).
- [ ] B7. Puente endurecido: sin `<script>`, `on*=` ni `javascript:`; acceso solo a su raíz.

### C. Rendimiento demostrable y honesto
- [ ] C1. Implementación en [js-framework-benchmark](https://github.com/krausest/js-framework-benchmark) (categoría *keyed*).
- [ ] C2. Benchmarks propios con tres columnas: Volt, JS manual equivalente y framework de referencia.
- [ ] C3. Métricas: tamaño (brotli), tiempo hasta interactivo, memoria, operaciones/segundo y sobrecoste del journal (I1).
- [ ] C4. Todo reproducible con un comando (`npm run bench`).

### D. Experiencia de desarrollo
- [ ] D1. Playground online con enlaces compartibles.
- [ ] D2. Errores estilo Elm/Gleam con códigos y correcciones sugeridas (I13).
- [ ] D3. LSP: errores en vivo, autocompletado, ir a definición, renombrar.
- [ ] D4. `volt fmt`, `volt new`, `volt dev` con recarga en caliente.
- [ ] D5. Avisos de accesibilidad en compilación (imagen sin `alt`, botón sin texto, input sin etiqueta).
- [ ] D6. Depuración con source maps hacia el `.volt`.

### E. Interop y ecosistema
- [ ] E1. `extern fn` para llamar a JS de forma tipada (declarado en el manifiesto, I8).
- [ ] E2. `volt build --target web-component`.
- [ ] E3. Plugin de Vite y paquete en npm.
- [ ] E4. Librería estándar: strings, matemáticas, fechas, JSON, `fetch`, timers, almacenamiento.
- [ ] E5. Módulos (`import`).

### F. Documentación
- [ ] F1. Web oficial con tutorial interactivo.
- [ ] F2. Referencia completa del lenguaje y de la librería estándar.
- [ ] F3. 5+ ejemplos reales (TodoMVC, widget de pago simulado, editor con deshacer, dashboard con worker, formulario largo persistente).
- [ ] F4. Guías "Volt para devs de React / Svelte".
- [ ] F5. Página "Limitaciones y lo que Volt NO es".

### G. Comunidad y sostenibilidad
- [ ] G1. Licencia (MIT o Apache-2.0), `CONTRIBUTING.md`, código de conducta.
- [ ] G2. Proceso de RFC.
- [ ] G3. Canal de comunidad.
- [ ] G4. CI pública y versionado semántico.
- [ ] G5. Financiación (GitHub Sponsors / Open Collective).

---

### H. Utilidad diaria (sin esto no se usa en serio)
- [ ] H1. Estilos: CSS con alcance por componente, clases condicionales y temas.
- [ ] H2. Eventos completos: teclado, ratón, táctil, foco, arrastrar y archivos.
- [ ] H3. Formularios: validación, números, `select`, casillas y errores por campo.
- [ ] H4. Rutas y URL: navegación, parámetros y botón atrás.
- [ ] H5. `volt test`: probar funciones y vistas sin navegador.
- [ ] H6. Interop en ambos sentidos: usar librerías JS y usar Volt desde React, Vue o HTML, con tipos de TypeScript generados.
- [ ] H7. Fechas, números e idiomas (se puede apoyar en `Intl`).
- [ ] H8. Depurar en el navegador: inspeccionar `state` y poner puntos de ruptura.
- [ ] H9. Adopción gradual: meter un solo componente Volt en una web existente en menos de 15 minutos.

### I. Tracción (cómo saber si va camino de ser conocido)

| Puerta | Condición medible | Si no se cumple |
|---|---|---|
| Tras Fase 0.5 | 20 devs prueban el playground; ≥ 70 % entiende la idea en 30 s y ≥ 5 quieren seguirlo | Cambiar mensaje o enfoque antes de construir más |
| Tras Fase 2 | 3 personas ajenas crean algo sin tu ayuda | Arreglar documentación, errores e instalación |
| Antes del lanzamiento | 1 usuario real y 1 segundo mantenedor o revisor habitual | Retrasar el lanzamiento |
| 6 meses después | Usuarios que repiten, contribuciones externas, 2 proyectos en producción | Centrarse en un solo mercado o convertir la idea en librería |

Los umbrales son orientativos: fíjalos antes de medir y no los muevas después.

### J. La persona y los recursos
- [ ] J1. Horas semanales reales apuntadas y plan recalculado cada trimestre.
- [ ] J2. Contenido en inglés (web, documentación y artículos), con español como plus.
- [ ] J3. Dominio y nombre propios. "Volt" ya lo usan, entre otros, un framework web de Ruby y otro de Python.
- [ ] J4. Alguien con experiencia en seguridad antes de anunciar I8.

---

## 10. Hoja de ruta por fases

```mermaid
flowchart LR
  F0["Fase 0: Higiene y honestidad"] --> F05["Fase 0.5: Prototipo público"]
  F05 --> F1["Fase 1: Núcleo transaccional"]
  F1 --> F2["Fase 2: Lenguaje mínimo completo"]
  F2 --> F3["Fase 3: Motor de rendimiento"]
  F2 --> F4["Fase 4: Superpoderes de producto"]
  F3 --> F5["Fase 5: Confianza y embebido"]
  F4 --> F5
  F2 --> F6["Fase 6: Experiencia de desarrollo e IA"]
  F5 --> F7["Fase 7: Lanzamiento"]
  F6 --> F7
  F7 --> F8["Fase 8: Comunidad y 1.0"]
```

> Estimaciones orientativas para **una persona a media jornada** con ayuda de IA.
> - **Lanzamiento recortado (recomendado):** Fases 0, 0.5, 1, 2, 6 parcial, I5, I14, I15 e I17 → unos **11–15 meses**.
> - **Plan completo, con I14–I21:** **19–28 meses**. Una sola persona no puede hacer la Fase 6 "en paralelo": son horas aparte.

### Fase 0 — Higiene y honestidad (1–2 semanas)

| Tarea | Hecho cuando… |
|---|---|
| 0.1 Elegir nombre definitivo (comprobar npm, GitHub, dominio, extensión de archivo) | Nombre registrado |
| 0.2 Repositorio con `LICENSE`, `.gitignore`, `CONTRIBUTING.md`, código de conducta | Repo publicado |
| 0.3 CI (GitHub Actions) en Windows/macOS/Linux | Insignia verde |
| 0.4 Benchmark justo con tres columnas (D2) | Cifras honestas publicadas |
| 0.5 README honesto: quitar "zero GC", añadir "Limitaciones actuales" | Ninguna afirmación falsa |
| 0.6 Límites comprobados y división entre cero con mensaje (D5, D7) | Tests nuevos en verde |

### Fase 0.5 — Prototipo público (6–8 semanas)

Lo mínimo para saber si la idea interesa antes de invertir un año:

| Tarea | Hecho cuando… |
|---|---|
| Playground básico en el navegador | Se edita y ejecuta sin instalar nada |
| Rollback simplificado (copiar toda la memoria antes del evento y aplicar el DOM al final) | La demo 2 funciona; no hace falta que sea rápido |
| Una `invariant` y un `volt break` rudimentario (secuencias al azar) | Encuentra el fallo del carrito de ejemplo |
| Página de una sola pantalla con la demo | Enseñada a 20 desarrolladores |
| Decidir con la puerta I de la sección 9 | Continuar, cambiar o parar |

### Fase 1 — Núcleo transaccional (13–19 semanas)

**Objetivo:** implementar la regla de eventos atómicos y que Volt sea seguro y estable. Estimación revisada: **13–19 semanas** (incluye 1.0a y 1.0b).

| Tarea | Hecho cuando… |
|---|---|
| 1.1 Envolver todos los puntos de entrada en "eventos" (el puente solo llama envoltorios) | Ningún código Volt se ejecuta fuera de un evento |
| 1.0a **I3 mínimo**: búfer de cambios DOM y efectos, aplicado solo al terminar bien | Un *panic* no deja cambios en DOM, red ni almacenamiento |
| 1.0b `enum` + `match` exhaustivo | Base lista para `Option` y `Result` |
| 1.2 **I2** Memoria por eventos (cabeceras, funciones de copia por tipo, semiespacios) | 1M de eventos con memoria estable, pausa p99 < 1 ms |
| 1.3 **I1** Journal de escrituras + rollback + panics con mensaje y línea | Test de 10.000 eventos con 10 % de panics: estado idéntico |
| 1.4 Liberar `nodes[]` en el puente; quitar `indexOf` (D4) | Sin crecimiento tras crear/borrar 100.000 filas |
| 1.5 `if` real: montar/desmontar en vez de `display:none` (D6) | Los nodos ocultos no existen en el DOM |
| 1.6 Registrar los `state` que leen las funciones (D9) y mutaciones vía locales (D10) | Tests de reactividad en verde |
| 1.7 `Option<T>`, `Result<T, E>` | Sin `null` en el lenguaje |
| 1.8 Fuzzing del compilador + `docs/SPEC.md` | 100.000 programas sin fallos; spec publicada |

### Fase 2 — Lenguaje mínimo completo (10–16 semanas)

| Característica | Ejemplo | Prioridad |
|---|---|---|
| Módulos | `import { Badge } from "./ui.volt"` | Alta |
| `extern fn` tipado (interop con JS) | `extern fn chart(data: List<f64>)` | Alta |
| Estilos con alcance | `style { li.done { opacity: 0.5 } }` | Alta |
| Rutas | `route "/tarea/:id"` | Alta |
| Tests (`volt test`) | `test "añadir" { ... }` | Alta |
| `if` como expresión | `class={if t.done { "done" } else { "" }}` | Alta |
| Interpolación de strings | `"{n} pendientes"` | Alta |
| `for` en funciones | `for t in todos { ... }` | Alta |
| Estado local en componentes | `component Counter() { state n: i32 = 0 }` | Alta |
| Props de callback y slots | `Button(on_press=save) { "Guardar" }` | Alta |
| `async` / `await` + `fetch` | `await get_json(url)` | Alta |
| `for` anidados | Tablas, grids | Alta |
| Valores derivados y efectos | `derived total = ...`, `effect { ... }` | Media |
| `Map<K, V>`, métodos de colección | `filter`, `map`, `find`, `sort` | Media |
| Closures | `todos.filter(fn(t) { !t.done })` | Media |
| Timers | `every(1000, tick)` | Media |

**Criterio de salida:** TodoMVC completo según la [especificación oficial](https://github.com/tastejs/todomvc/blob/master/app-spec.md).

### Fase 3 — Motor de rendimiento (5–8 semanas)

| Tarea | Hecho cuando… |
|---|---|
| **I3** Completar y optimizar el búfer | 1 cruce Wasm↔JS por evento |
| **I4** Listas sin diff + `key` para reasignaciones | Exactamente 1 operación DOM por `push`/`remove`/edición |
| **I7** Snapshot en compilación + enganche sin hidratación | Interactivo en el mismo frame del primer pintado |
| Optimizaciones: plegado de constantes, código muerto, *inlining*, `wasm-opt` opcional | −10–30 % de tamaño |
| Puente minificado | < 2 KB gzip |
| Implementación en js-framework-benchmark | Resultados publicados |

### Fase 4 — Superpoderes de producto (8–12 semanas)

| Tarea | Hecho cuando… |
|---|---|
| **I5** `history`, `undo()`, `redo()`, `no_history` | Test de 100 operaciones + 100 deshacer = estado inicial |
| **I6** Grabación y `volt replay` | Reproducción byte a byte de 1.000 eventos |
| **I10** `persist` + `migrate` + error de esquema | Cambiar un `struct` sin migración no compila |
| **I11** `worker fn` + `spawn ... then` | Demo de 60 FPS durante un cálculo pesado |

### Fase 5 — Confianza y embebido (6–10 semanas)

| Tarea | Hecho cuando… |
|---|---|
| `volt build --target web-component` | `<mi-widget>` funciona en React, Vue, WordPress y HTML plano |
| **I8** `widget { uses ... }`, `volt audit`, puente endurecido | Batería de ataques bloqueada; revisión de seguridad externa |
| **I9** `budget { ... }` | Build falla al superar el tamaño; panic + rollback al superar memoria |
| `extern fn` dentro de widgets | Solo funciones declaradas y aprobadas por la web anfitriona |
| Librería estándar básica | `std/str`, `std/math`, `std/json`, `std/http`, `std/time`, `std/storage` |

### Fase 6 — Experiencia de desarrollo e IA (8–10 semanas, en paralelo con 3–5)

| Herramienta | Impacto |
|---|---|
| **Playground online** (el compilador es JS puro: corre en el navegador) | ⭐⭐⭐⭐⭐ |
| Errores estilo Elm con códigos `V0xxx` y correcciones | ⭐⭐⭐⭐⭐ |
| **I13** `volt check --json`, `volt fix` | ⭐⭐⭐⭐ |
| LSP + extensión de VS Code en el Marketplace | ⭐⭐⭐⭐ |
| **I12** `volt explain` + resaltado de actualizaciones | ⭐⭐⭐ |
| `volt fmt`, `volt new`, `volt dev` con HMR, plugin de Vite | ⭐⭐⭐⭐ |
| Avisos de accesibilidad | ⭐⭐⭐ |
| Source maps | ⭐⭐⭐ |

### Fase 7 — Lanzamiento (ver sección 12)

### Fase 8 — Comunidad y 1.0 (ver sección 13)

---

## 11. Experimentos de validación

Cada innovación es una **hipótesis**. Si el experimento falla, se rediseña o se deja de anunciar. Esto es lo que protege la credibilidad del proyecto.

| Hipótesis | Experimento | Pasa si… | Si falla… |
|---|---|---|---|
| I1 cuesta poco | Benchmark con y sin journal | Sobrecoste < 10 % | Journal solo en modo desarrollo o solo para estado marcado |
| I2 no se nota | 1M eventos, medir pausas | p99 < 1 ms con 100 KB vivos | Recolección incremental o WasmGC como alternativa |
| I3 acelera de verdad | js-framework-benchmark antes/después | Mejora medible en creación de filas (la cifra se fija tras un prototipo) | Mantener llamadas directas para operaciones aisladas |
| I4 gana a la reconciliación | Operaciones de lista frente a Solid y Svelte | Igual o mejor en las operaciones de mutación | Usar reconciliación con clave también para mutaciones |
| I5 escala | 200 pasos de historia en una app de 1 MB | Memoria extra < 5 MB | Comprimir journals o reducir el límite por defecto |
| I6 es práctico | Grabar sesiones reales de 10 minutos | < 200 KB por sesión | Registrar solo los últimos N eventos |
| I7 arranca más rápido | Lighthouse en móvil simulado | Mejor tiempo hasta interactivo que SvelteKit en la misma app | Usarlo solo cuando el estado inicial es grande |
| I8 es seguro | Batería de ataques + revisión externa | 0 escapes | No anunciar la seguridad hasta corregirlo |
| I13 ayuda a la IA | 50 tareas, Volt frente a TS+React | Más tareas correctas al primer intento o tras un ciclo de corrección | Mejorar los mensajes antes de anunciarlo |
| El mensaje funciona | Enseñar la portada a 20 devs | ≥ 70 % entiende qué es y para qué sirve en 30 segundos | Reescribir el posicionamiento |

---

## 12. Lanzamiento

### 12.1 Material obligatorio
- [ ] Web oficial: frase del superpoder, vídeo de 30 segundos y botón "Pruébalo ahora".
- [ ] Playground con las demos 1–4 precargadas.
- [ ] Tutorial interactivo de 10–15 pasos.
- [ ] Documentación de referencia completa.
- [ ] 5+ ejemplos reales (sección 9, F3).
- [ ] Página de benchmarks reproducibles con metodología.
- [ ] Página "Limitaciones y lo que Volt NO es".
- [ ] Al menos un usuario externo usándolo en algo real y dispuesto a contarlo.

### 12.2 Plan de difusión
1. **Lanzamiento suave:** 10–20 desarrolladores de confianza, 2 semanas de feedback.
2. **Artículo técnico principal** (en inglés): *"Transactional UI: what happens when every click is a database transaction"*. Explicar los eventos atómicos, el journal y el GC entre eventos.
3. **Artículos de seguimiento**, uno al mes: listas sin diff, widgets con capacidades, replay de sesiones, cómo emitir Wasm a mano.
4. **Show HN** + Reddit (`r/programming`, `r/WebAssembly`, `r/ProgrammingLanguages`, `r/webdev`) + Lobsters + X/Bluesky + dev.to.
5. **Responder a todo** durante las primeras 48 horas, reconociendo las críticas válidas.
6. **Charlas:** meetups → conferencias (JSConf, WasmCon, FOSDEM, conferencias de seguridad web para I8).

### 12.3 Errores a evitar
- ❌ Benchmarks inflados o comparaciones injustas.
- ❌ Afirmaciones absolutas ("deja obsoleto a React", "primer lenguaje que…" sin comprobar).
- ❌ Anunciar seguridad (I8) sin revisión externa.
- ❌ Lanzar sin playground, documentación ni ejemplos.
- ❌ Responder a la defensiva.

---

## 13. Comunidad, estabilidad y 1.0

- **Gobernanza:** RFCs en `rfcs/`; equipo núcleo de 2–5 personas cuando haya contribuidores.
- **Contribuidores:** issues `good first issue` y guía de arquitectura del compilador.
- **Estabilidad:** sintaxis congelada en la 1.0 con promesa de compatibilidad; cambios mediante ediciones y `volt migrate`.
- **Financiación:** GitHub Sponsors y Open Collective; después, patrocinio de empresas usuarias (el mercado de widgets embebidos tiene empresas con presupuesto).
- **Casos de uso:** documentar cada uso en producción.

---

## 14. Métricas de éxito

| Etapa | Momento aproximado | Indicadores |
|---|---|---|
| Proyecto curioso | Tras Fases 0–1 | 100–500 estrellas, primeros issues de desconocidos |
| Proyecto notable | Tras el lanzamiento | 1.000–5.000 estrellas, portada de HN, 5+ contribuidores externos |
| Herramienta usada | 1–2 años | 1.000+ descargas semanales en npm, primeros widgets en producción |
| Lenguaje reconocido | 3–5 años | 10.000+ estrellas, charlas de terceros, empresas patrocinando, aparece en encuestas (State of JS, Stack Overflow) |

> Las estrellas miden interés, no utilidad. La métrica que importa es **cuánta gente lo usa para algo real y lo recomienda**.

---

## 15. Riesgos

| Riesgo | Probabilidad | Mitigación |
|---|---|---|
| Benchmarks criticados como injustos | Alta si no se corrige | Fase 0.4, js-framework-benchmark, tres columnas |
| Agotamiento del creador | Alta | Fases acotadas, co-mantenedores pronto, financiación |
| Demasiadas innovaciones a la vez, ninguna terminada | Alta | Orden estricto: Fase 1 completa antes de anunciar nada; cada innovación con su experimento |
| "Ya existe Svelte/Solid/Leptos" | Alta | Posicionamiento en garantías (sección 6), no en velocidad |
| Fallo de seguridad en I8 tras anunciarlo | Media | Revisión externa obligatoria; programa de reporte de vulnerabilidades |
| El journal (I1) resulta caro | Media | Experimento de la sección 11; modo opcional |
| Un framework grande incorpora la misma función | Alta | Publicar pronto y apoyarse en la combinación, no en una sola función |
| Choque de nombre/marca | Alta | Fase 0.1 |
| El compilador se vuelve inmantenible | Media | Refactor por capas (sección 16) antes de la Fase 2 |
| Cambios en navegadores o en Wasm | Baja | Seguir propuestas oficiales (WasmGC, Component Model) |

---

## 16. Arquitectura del compilador

El compilador actual va directo de AST a bytes. Para soportar las innovaciones necesita capas:

```mermaid
flowchart LR
  A["Código .volt"] --> B["Lexer"]
  B --> C["Parser - AST"]
  C --> D["Módulos y nombres"]
  D --> E["Tipos y manifiesto"]
  E --> F["IR de Volt"]
  F --> G["Análisis de escrituras"]
  F --> H["Análisis reactivo"]
  G --> I["Journal y GC por tipo"]
  H --> J["Operaciones DOM y filas"]
  I --> K["Optimizaciones"]
  J --> K
  K --> L["Emisor Wasm"]
  L --> M["wasm + puente + manifiesto + snapshot"]
```

**Piezas nuevas clave:**
- **Análisis de escrituras:** qué memoria persistente modifica cada función (lo usan I1, I5, I10 y la reactividad).
- **Generador de funciones por tipo:** copia (I2), serialización (I10), comparación y hash.
- **Runtime de eventos** en el puente: un único punto de entrada que hace grabar → ejecutar → aplicar búfer (o deshacer) → recolectar.

**Reorganización del código:**
- Dividir `src/wasm.mjs` en `src/codegen/` (expresiones, sentencias, UI, runtime, GC, journal).
- Separar la CLI del compilador para que `src/compiler.mjs` no importe `node:fs` y pueda ejecutarse en el navegador (necesario para el playground).
- Tipar el propio compilador (JSDoc estricto o TypeScript).
- **Hito a largo plazo (opcional):** escribir el compilador de Volt en Volt (*self-hosting*).

---

## 17. Todos los pasos, en orden

Un paso no empieza hasta que el anterior del que depende está hecho.

### A. Cimientos

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 1 | Elegir nombre libre y registrar dominio, npm y organización | Todo reservado |
| 2 | Publicar repositorio con licencia, guía y código de conducta | Es público |
| 3 | Montar CI en Windows, macOS y Linux | Cada cambio se prueba solo |
| 4 | Rehacer el benchmark y el README | Ninguna cifra sin comando que la reproduzca |
| 5 | Comprobar límites y división entre cero | Hay error con línea y tests |

### B. Validar la idea

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 6 | Separar CLI y compilador | Compila dentro del navegador |
| 7 | Hacer playground y rollback provisional | La demo del botón roto funciona |
| 8 | Enseñarlo a 20 desarrolladores | Decisión escrita: seguir, cambiar o parar |

### C. Núcleo

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 9 | Dividir el generador de código en módulos | Los tests siguen en verde |
| 10 | Envolver todas las entradas en eventos | Nada se ejecuta fuera de una transacción |
| 11 | Encolar DOM y efectos (I3 mínimo) | Un fallo no deja rastro |
| 12 | Journal y rollback (I1) | 10.000 eventos con fallos sin diferencias |
| 13 | Recolector entre eventos (I2) | Memoria estable tras 1M de eventos |
| 14 | Corregir D4, D6, D9 y D10 | Cada uno tiene su test |
| 15 | `enum`, `match`, `Option`, `Result` | No existe `null` |
| 16 | Fuzzing y especificación | Spec publicada y fuzzer en CI |

### D. Que sirva para apps reales

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 17 | Módulos, estado local, slots y colecciones | Una app de varios archivos compila |
| 18 | `async`/`await` con las reglas de la sección 3 | Tests de respuestas desordenadas |
| 19 | Interop, estilos, formularios y rutas | Condiciones H1–H4 y H6 cumplidas |
| 20 | `volt test`, formateador, errores y LSP | Un externo trabaja sin preguntarte |
| 21 | Completar TodoMVC y 2 apps tuyas | Las usas de verdad |

### E. El superpoder

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 22 | Deshacer y rehacer (I5) | Borrar, recolectar y deshacer funciona |
| 23 | Invariantes (I14) | Una regla rota revierte el evento |
| 24 | `volt break` (I15) | Encuentra y reduce un fallo sembrado |
| 25 | `preview` (I17) | No deja ningún rastro en estado, DOM ni red |
| 26 | Publicar los retos de la sección 8.1 | Código de todos los lados abierto |
| 27 | Conseguir 1 usuario real y 1 revisor | Ambos aceptan contarlo o figurar |

### F. Lanzamiento

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 28 | Web, tutorial, referencia y limitaciones | Un principiante hace su primera app en 30 min |
| 29 | Lanzamiento suave de 2 semanas | Fallos graves resueltos |
| 30 | Artículo principal, Show HN y comunidades | Publicado y con respuestas en 48 h |

### G. Después

| Paso | Qué hacer | Hecho cuando… |
|---|---|---|
| 31 | Medir y elegir un mercado | Decidido con datos de la puerta de 6 meses |
| 32 | I6 e I10 | Según lo que pidan los usuarios |
| 33 | I18 e I16 | Un agente completa una tarea y la red hostil no rompe las reglas |
| 34 | I19 e I20 | Se detecta un cambio de comportamiento antes de publicar |
| 35 | I4, I7 e I11 | Solo si las mediciones los justifican |
| 36 | I8 e I9 con revisión de seguridad | 0 escapes conocidos |
| 37 | I21, solo con tracción y más manos | Dos clientes convergen tras trabajar sin conexión |
| 38 | I12 e I13 | Mejora medida |
| 39 | Gobernanza, RFCs y 1.0 | Sintaxis estable y promesa de compatibilidad |

> [!TIP]
> I1 e I2 son la piedra angular. Si hay que recortar, recorta innovaciones, no documentación, errores ni interop.

---

## 18. Resumen

**Volt no se hará famoso por ser "más rápido que todo".** Puede destacar si convierte una idea sencilla —**cada interacción es una transacción atómica**— en garantías que ningún otro lenguaje de UI ofrece juntas:

- Un error de ejecución **nunca deja la app a medias** (I1).
- Las **reglas que declares se cumplen**, y el compilador intenta romperlas antes que tus usuarios (I14, I15).
- **Deshacer, reproducir errores y guardar estado** vienen de serie (I5, I6, I10).
- Sus **widgets se pueden auditar** y meter en cualquier web sin miedo (I8, I9).
- Las listas se actualizan **sin diff** y la memoria se gestiona **sin pausas durante los eventos** (I2, I4).

Para lograrlo hacen falta pruebas honestas, un playground, buena documentación, un primer mercado concreto (widgets embebibles y herramientas de edición) y constancia durante años.
