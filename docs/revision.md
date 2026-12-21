# Revisión de pols-task-executor

Lista de puntos a atender uno a uno. Marcar `[x]` al terminar y anotar la decisión tomada si aplica.

Referencias a código: [src/index.ts](../src/index.ts).

---

## 1. Bugs reales

- [x] **1.1 `every` falla con muchos valores** ([index.ts:230](../src/index.ts#L230))
  Con `pols-date` 2.x, `minutesDifference` devolvía solo el componente de minutos (0-59), no el total, y `every: 7`, `45` o `90` se desfasaba.
  - **Resuelto:** `pols-date` 3.0.0 devuelve minutos totales. Se llama con `{ integerOnly: true }` para obtener un entero (el tick llega con `:00.5`, sin esa opción el valor sería fraccionario y `% every` nunca daría 0).
  - Nota: `package.json` ya exige `^3.0.0`.

- [x] **1.2 Tareas con función quedan en RUNNING para siempre** ([index.ts:136](../src/index.ts#L136))
  El `.then/.catch` solo escribía el log: no llamaba a `finishTask` ni a `onAfterExecute`, y la tarea no volvía a correr.
  - **Resuelto:** al terminar (con éxito o error) se llama a `finishTask` y a `onAfterExecute` (`code` 0/1, `killed: false`), protegido con `try/catch` como en los procesos.
  - Se envuelve en `Promise.resolve().then(...)`, así se capturan errores síncronos y funciones que no retornan promesa. `PCommand` ahora es `() => void | Promise<void>`.
  - Verificado con una prueba manual: async, sync normal y sync que lanza error vuelven a `REPOSE`, disparan `onAfterExecute` y se pueden ejecutar de nuevo.
  - Pendiente aparte: `duration` sigue sin calcularse (2.3).

- [x] **1.3 `shellQuote.parse(...).filter(string)` descarta operadores en silencio** ([index.ts:91](../src/index.ts#L91))
  `a && b` se ejecutaba como `a b`. Pipes, redirecciones `>`, globs `*.js` y variables `$VAR` se perdían o se vaciaban.
  - **Decisión:** por defecto se mantiene `ejecutable + args`, pero los operadores/globs/comentarios y el comando vacío producen un error claro (la tarea no se ejecuta, se loguea y se dispara `onAfterExecute` con `error: true`). Opción `shell: true` por tarea para quien necesite pipes, `&&`, etc.
  - Las variables `$VAR` ahora se expanden con `process.env` (en Windows `%VAR%` no se expande sin `shell: true`).
  - Efecto lateral: si `run` falla antes de lanzar el proceso (incluido `onBeforeExecute` que lanza error), ahora también se dispara `onAfterExecute` (parte del 2.7).
  - Verificado: comando válido, operador `&&`, glob, vacío y `shell: true`.

- [x] **1.4 Typo `starDate` en la validación** ([index.ts:214](../src/index.ts#L214))
  Comprobado con `pols-validator` 4.2.7: el validador **sí descartaba** `startDate` del resultado (`sanitized`), así que la fecha de inicio nunca se respetaba (una tarea con `startDate` futura se ejecutaba igual).
  - **Resuelto:** renombrado a `startDate`.
  - **Hallazgo extra:** `pols-validator` 4.x exige `PRules.PDateClass = PDate` antes de validar fechas; sin eso lanza error en cuanto un schedule trae `validity`. Se registra al inicio de `index.ts`.
  - **Hallazgo extra:** `isDate()` truncaba la hora (`clearClockTime`), por lo que una `endDate` con hora quedaba en 00:00. Se cambió a `isDateTime()` para respetar la hora indicada.
  - **Decidido (se deja como está):** `endDate` es un instante exacto. Una `endDate` solo con fecha (`'2030-12-31'`) equivale a las 00:00, por lo que ese día no se ejecuta. Para incluirlo hay que indicar la hora (`'2030-12-31 23:59'`).
  - Verificado: `startDate` futura y `endDate` pasada se omiten; vigente y sin `validity` se ejecutan.

- [x] **1.5 `stopTask` en Linux/macOS no mata el proceso** ([index.ts:437](../src/index.ts#L437))
  `pkill -TERM -P pid` mataba hijos, no el proceso mismo; sin timeout; una segunda llamada dejaba la primera promesa colgada.
  - **Resuelto:** `killTree` termina el proceso **y todos sus descendientes**. Windows: `taskkill /F /T` (con respaldo `process.kill` si `taskkill` falla). Linux/macOS: se listan los descendientes con `pgrep -P` (recursivo, antes de enviar la señal) y se envía la señal a todos. Sin dependencias nuevas y sin `detached` (no cambia qué pasa con los hijos si el ejecutor muere).
  - `stopTask(id, { gracePeriod = 5000 })`: en Linux/macOS envía SIGTERM, a los `gracePeriod` ms SIGKILL, y a otros `gracePeriod` ms resuelve `false` (y loguea el error). En Windows el cierre es forzado y resuelve `false` si no termina en `gracePeriod`.
  - Una segunda llamada mientras hay una detención en curso espera el mismo resultado (`task.stopping`).
  - **Verificado en Windows** (proceso con nieto: ambos mueren, `killed: true`, se puede volver a ejecutar y detener). **Linux/macOS probado solo simulando la plataforma** (`os.platform` → `linux` y un `pgrep` de prueba sobre Windows), incluido el escalado SIGTERM → SIGKILL. Conviene una prueba real en Linux/macOS.
  - Requiere `pgrep` en el sistema (viene con procps en Linux y en macOS). Si no existe, solo se mata el proceso principal.

- [x] **1.6 `stop()` usa `clearInterval` sobre un `setTimeout`** ([index.ts:336](../src/index.ts#L336))
  Funcionaba en Node pero el tipo de `idTimer` era incorrecto. Además, `start()` dos veces creaba dos timers y duplicaba ejecuciones.
  - **Resuelto:** `idTimer` tipado como `setTimeout`, `stop()` usa `clearTimeout`, y `start()` no hace nada si ya está en marcha.
  - `start()` y `stop()` ahora devuelven `boolean` (`false` si no hubo cambio). `stop()` loguea "Sistema detenido".
  - Verificado: dos `start()` seguidos dejan un solo timer; dos `stop()` seguidos no fallan; se puede reiniciar.

- [x] **1.7 Código muerto en `startTime > endTime`** ([index.ts:247](../src/index.ts#L247))
  El chequeo llegaba después de los `continue` que ya filtraban esos casos, así que el error nunca se logueaba.
  - **Resuelto:** se elimina el código muerto y la validación pasa a `compileSchedules` (al registrar): `startTime` posterior a `endTime` lanza un error en `set()`; `startTime` igual a `endTime` es válido (un solo minuto); una hora inválida también lanza.
  - **Decidido:** los rangos que cruzan la medianoche (22:00 → 06:00) **no se soportan**; el mensaje de error indica dividirlos en dos programaciones (`startTime: '22:00'` y `startTime: '00:00', endTime: '06:00'`). Nota: con `every` la cuadrícula se calcula desde `startTime` de cada programación, así que el segundo tramo arranca alineado a las 00:00.

---

## 2. Robustez

- [x] **2.1 Excepciones sin capturar:** `onInterval` no tenía `try/catch` y `onStd` se invocaba sin protección en eventos de stream. **Resuelto:** la revisión de cada tarea (`checkTask`) va en su propio `try/catch` (un error en una tarea se loguea y no impide revisar las demás ni tumba el proceso), y `onStd` pasa por `emitStd`, que captura y loguea los errores del manejador.
- [x] **2.2 `killMethods` global al módulo:** eliminado al resolver el 1.5; el estado de detención ahora es `task.stopping`, por tarea (excluido de `toJSON`).
- [x] **2.3 `duration` nunca se calculaba.** **Resuelto:** `finishTask` la calcula en milisegundos (`runningEnd - runningStart`).
- [x] **2.4 `removeTask` no detenía** una tarea en ejecución. **Resuelto:** si es un comando en ejecución se detiene con `stopTask` (sin esperar el resultado, `removeTask` sigue siendo síncrono y `onAfterExecute` llega con `killed: true`). Una tarea de tipo función no se puede interrumpir: termina su ejecución actual, se loguea un aviso y no se vuelve a programar (la cancelación real llegará con `AbortSignal`, punto 5.3).
- [x] **2.5 Chunks de stdout/stderr tratados como líneas completas.** **Resuelto:** la salida se lee con `readline` y `onStd` se llama **una vez por línea** (antes, una vez por chunk, con posibles varias líneas o líneas cortadas). **Cambio de comportamiento:** se omiten las líneas vacías y solo se recorta el final de cada línea (antes se recortaba también el inicio del chunk, ahora se conserva la sangría). La última línea sin salto final se emite al cerrarse el flujo. Verificado con un carácter multibyte partido entre dos chunks.
- [x] **2.6 Solapamiento silencioso.** **Resuelto:** si a la tarea le toca ejecutarse y la ejecución anterior sigue en curso, se loguea un `warning` ("omitida: la ejecución anterior sigue en curso"). Solo avisa cuando el schedule coincide con ese minuto (no cada minuto mientras corre).
- [x] **2.7 Fallo de `spawn` (ej. ENOENT).** En este entorno (cross-spawn en Windows) el evento `close(1)` sí llega tras el `error`, así que el riesgo era sobre todo teórico. **Resuelto igualmente:** el cierre pasa por una función `end` idempotente; si el proceso nunca se lanzó (sin `pid`) se cierra desde el evento `error`, y `onAfterExecute` se dispara exactamente una vez. Verificado con un ejecutable inexistente.

---

## 3. Precisión y optimización

- [x] **3.1 Validar una sola vez en `set()`** ([index.ts:189](../src/index.ts#L189)): antes se construían los `rules()` cada minuto, por tarea y por schedule.
  - **Resuelto:** la programación se valida y normaliza al registrar la tarea (`compileSchedules`) y se guarda en `task.compiledSchedules` (excluido de `toJSON`).
  - **Cambio de comportamiento:** un schedule inválido ahora **lanza un error en `set()`** (y por tanto en el constructor) en lugar de loguearse cada minuto. `set()` es atómico: valida todas las tareas recibidas antes de registrar ninguna.
  - El constructor ahora asigna `logger` antes de llamar a `set()`.
- [x] **3.2 Tick truncado al minuto** ([index.ts:243](../src/index.ts#L243)): todas las comparaciones usan `tick` (instante actual con segundos y ms en 0), no `now` (que llega con `:00.5`).
  - `lastTick` guarda el último minuto evaluado: si el reloj retrocede o el temporizador dispara dos veces en el mismo minuto, no se vuelve a evaluar.
  - Verificado con reloj simulado: `every` 7 y 5 con rango horario, `hours/minutes`, arreglos de schedules, tick repetido y tick atrasado.
- [x] **3.3 Offset de +500 ms.** **Resuelto:** constante `TIMER_MARGIN_MS = 50` (las tareas arrancan ~50 ms después del segundo 00 en lugar de 500). Si `setTimeout` despertara antes de tiempo (:59.999), `lastTick` evita repetir el minuto ya evaluado y el siguiente temporizador se calcula desde el reloj real (~51 ms). Verificado con reloj simulado.
- [x] **3.4 Log ruidoso.** **Resuelto:** "Revisando tareas a ejecutar" pasa a `debug`. El getter `log` ahora crea el objeto una sola vez (cada método lee `this.logger` al invocarse, así que reasignar `logger` sigue funcionando).
- [x] **3.5 Semántica de `days` + `weekDays`.** **Decidido:** se mantiene AND (comportamiento actual) y se documenta en el JSDoc de `PSchedule`, indicando la diferencia con cron.
- [x] **3.6 Zona horaria.** **Decidido:** se mantiene la hora local del sistema, sin opción de zona horaria; documentado en el JSDoc de `PSchedule`. También se documenta que una fecha sin hora equivale a las 00:00 (incluida `endDate`, ver 1.4).
- [x] **3.7 `success` sin `break`.** **Resuelto:** en cuanto un schedule coincide se deja de evaluar el resto.

---

## 4. Paquete

- [x] **4.1 devDependencies sin uso.** **Resuelto:** se quitaron `@types/express`, `@types/body-parser`, `@types/express-fileupload`, `@types/jsonwebtoken` y `@types/mime-types` (ningún archivo usa esos paquetes).
  - **No se tocaron** `eslint`, `@eslint/js`, `globals` y `typescript-eslint`: tampoco se usan (no hay archivo de configuración de ESLint), pero pueden formar parte de tu flujo de editor. Decisión tuya: quitarlos o añadir una configuración.
- [x] **4.2 `ts-node-dev` no estaba declarado y el script no recibía archivo.** **Resuelto:** `ts-node-dev` ahora es devDependency y `test:manual` ejecuta `test/index.ts` (verificado: arranca y lista la tarea). `npm test` es la suite automatizada (4.5).
  - `npm audit` informa 3 vulnerabilidades moderadas, todas en el árbol de `ts-node-dev` (`rimraf`/`glob`). Son solo de desarrollo: **0 en dependencias de producción** (`npm audit --omit=dev`).
- [x] **4.3 Metadata de publicación.** **Resuelto** en `package.json`:
  - `files: ["dist"]`: el paquete publicado tiene solo 3 archivos (`index.js`, `index.d.ts` y `package.json`, 9 kB). Antes habría incluido también `docs/` y otros.
  - `exports` (con `types` primero y `./package.json`) y se quitó `module`, que apuntaba a un archivo CommonJS (un empaquetador lo habría tratado como ESM). **Cambio:** los imports profundos (`pols-task-executor/dist/index.js`) ya no están permitidos.
  - `engines: { node: ">=18" }` para quien usa el paquete (las pruebas necesitan Node 22 o superior), `description` y `keywords`.
  - `prepublishOnly: npm test && npm run build` (no se publica con las pruebas en rojo ni con `dist` desactualizado); `export` pasa a ser solo `npm publish`; `prebuild` limpia `dist`.
  - `declarationMap` desactivado: los `.d.ts.map` apuntaban a `src/`, que no se publica.
  - Verificado instalando el `.tgz` en un proyecto vacío: carga, ejecuta una tarea y los tipos resuelven bajo `strict` con `NodeNext`.
- [x] **4.4 `strict: false`.** **Resuelto:** `strict: true` en `tsconfig.json` (y por tanto también en el de las pruebas); 0 errores. Cambios de tipos públicos que conviene conocer:
  - `PTaskSystem`: `runningStart`, `runningEnd`, `duration`, `process` y `stopping` pasan de opcionales a `T | null` (siempre se inicializan en `null`); `PTaskExecutor.idTimer` es `... | null`.
  - `PTaskDeclaration.schedule` y `PTaskSystem.schedule` son opcionales (una tarea sin programación solo se ejecuta con `runTask`; ya era así en el código).
  - `onAfterExecute` recibe `code: number | null` (`null` si el proceso terminó por una señal, como ya ocurría en la práctica).
  - Lógica: las comparaciones de fechas usan `timestampOf`, que lanza un error si la fecha es inválida (se registra por tarea) en lugar de comparar con `undefined`; los errores capturados se pasan al logger con `errorBody`; si `minutesDifference` devolviera `null`, la tarea no se ejecuta.
- [x] **4.5 Sin tests automatizados.** **Resuelto:** suite con el ejecutor de pruebas integrado de Node (`node:test`), sin dependencias nuevas. `npm test` compila (`tsconfig.test.json` → `.test-dist/`, ignorado por git y npm) y ejecuta `test/unit/*.test.ts`. **97 pruebas**, ~6 s:
  - `schedule.test.ts`: `every` (1, 2, 5, 7, 45, 90), rango horario, `hours`/`minutes`, arreglos de programaciones, `validity`, filtros `months`/`days`/`weekDays` (AND) y validación al registrar (`set()` atómico, `startTime > endTime`, etc.), con el reloj simulado de `mock.timers` (12 horas se simulan en milisegundos).
  - `timer.test.ts`: margen de 50 ms, autocorrección, despertar adelantado, tick repetido o atrasado, `start`/`stop`, logging.
  - `execution.test.ts`: ciclo de vida de tareas de tipo función, eventos, solapamiento, aislamiento de errores, administración de tareas.
  - `commands.test.ts` y `stop.test.ts`: procesos reales (script de apoyo `fixtures/child.ts`): salida por líneas, multibyte, variables, operadores rechazados, `shell: true`, ENOENT, `stopTask` sobre un árbol de procesos, escalado a SIGKILL, `removeTask`. Son independientes de la plataforma: en Linux/macOS ejercitan el camino real de `pgrep`.
  - **Comprobación con mutaciones:** se reintrodujo cada defecto corregido (18 mutaciones) y la suite los detecta, salvo dos equivalentes: `integerOnly` en `every` (ya es redundante porque `tick` está truncado al minuto, 3.2) y la idempotencia de `end()` (solo se ejercita en Linux/macOS, donde un ejecutable inexistente no tiene `pid`; en Windows `cross-spawn` sí lo tiene).
  - **Lección:** un nieto lanzado desde Node en Windows muere con su padre (libuv usa un *job object*), así que sin `detached` el test del árbol de procesos pasaba aunque `taskkill` no usara `/T`. El script de apoyo lanza el nieto `detached`.
  - Requiere Node 22 o superior (`mock.timers` con `Date`, glob en `--test`). Pendiente: probar la suite en Linux/macOS.

---

## 5. Mejora: tareas como función (`todo`)

Hecho (ver decisiones abajo). Partió de que una función en `command` ya funcionaba tras resolver el bug 1.2.

```ts
tasks: [{
  schedule: { every: 10 },
  todo: () => { ... }
}]
```

- [x] **5.1** `todo` como nombre nuevo. **Decisión:** `command` ya **no** acepta funciones (cambio incompatible, versión 2.0.0): `set()` lanza un error que indica usar `todo`.
- [x] **5.2** Funciones síncronas y asíncronas; el valor devuelto se ignora.
- [x] **5.3** Contexto `{ executor, task, type, signal }` (`this` = ejecutor; `executor` para funciones flecha). `stopTask` y `removeTask` abortan el `signal`.
  - **Decisión (opción A "honesta"):** una función no se puede matar. Si ignora la señal, `stopTask` resuelve `false` pasado `gracePeriod` y la tarea **sigue en `RUNNING`** hasta que termine sola (nunca hay dos ejecuciones simultáneas); `onAfterExecute` llega entonces con `killed: true`. Un `AbortError` / `signal.reason` tras una solicitud de detención se registra como detención, no como fallo.
  - Fuera de alcance (posible mejora): `stopTask(id, { abandon: true })`, reintentos. Un `timeout` se descartó a propósito (ver 5.6).
- [x] **5.4** Mismo ciclo de vida que los procesos: estado, `duration`, `onBeforeExecute` / `onAfterExecute` (exactamente una vez), aislamiento de errores y aviso de solapamiento.
- [x] **5.5** Tipos: unión `PTaskCommandDeclaration | PTaskTodoDeclaration` (`command` o `todo`, no ambos; `workPath` y `shell` solo en comandos), validada también en ejecución por `set()`.
- [x] **5.6** Aviso de ejecución prolongada: `expectedDuration` (minutos). **Decisión:** no se implementa un `timeout` que corte o libere la tarea, porque permitiría iniciarla de nuevo con la anterior aún colgada y acumular ejecuciones colgadas. En su lugar un `warning` al superar la duración esperada y otro cada minuto (5, 6, 7...), sin alterar el estado. Se cancela en `finishTask`, no mantiene vivo el proceso (`unref`).
- [x] **README.md** (con sección de migración desde 1.x) y versión **2.0.0** en `package.json`. No se publicó nada.

---

## Orden sugerido

1. Bugs 1.1, 1.2, 1.4, 1.6 y 3.1 (validación en `set()`) + 3.2 (tick truncado).
2. Decidir 1.3 (shell) y 1.5 (kill).
3. Robustez (sección 2).
4. Mejora `todo` (sección 5).
5. Paquete y tests (sección 4), idealmente tests antes del paso 1.

---

## 6. Después de la revisión

- [x] **6.1** CI en GitHub Actions (`.github/workflows/ci.yml`): Linux y Windows, Node 22 y 24. Es la forma de ejecutar `npm test` de forma nativa en Linux. **No se ha ejecutado aún** (requiere hacer push); la primera ejecución puede destapar fallos propios de Linux.
- [x] **6.2** Documentado en el README: minutos perdidos tras una suspensión y comportamiento en el cambio de horario de verano.
  - Hallazgo verificado con un reloj simulado en `America/New_York`: en el **retroceso** del horario de verano la hora repetida se omite completa. Causa: `tick` se reconstruye desde campos locales (`second = 0`), y en la hora ambigua eso resuelve a la primera ocurrencia, con un instante anterior a `lastTick`, que se descarta. Con `every: 15` se pierden 4 ejecuciones una vez al año. En el **adelanto** la hora inexistente no ejecuta nada (esperable).
  - **Decisión: se deja como está y documentado.** Alternativas valoradas: (A) dejarlo; (B) evaluar por instante real, que corrige `every` pero hace correr dos veces las tareas de hora fija en la hora repetida; (C) como cron, con `every` sin huecos y la hora fija solo en la primera pasada. La C es la más correcta pero añade lógica y pruebas por zona horaria que solo importan donde hay horario de verano, y el comportamiento deseado depende de cada desarrollador. Quien lo necesite puede usar `TZ=UTC`.
- [ ] **6.3** Pendiente: ejecutar el CI y revisar su resultado; configurar o quitar ESLint (sin configuración ni script `lint`); `npm audit` (3 avisos moderados, solo en `ts-node-dev`); CHANGELOG; campo `repository`; verificar el ejemplo de `PLogger` del README.
