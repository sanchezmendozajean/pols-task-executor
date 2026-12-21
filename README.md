# pols-task-executor

Ejecutor de tareas programadas para Node.js. Una tarea puede ser un **comando de shell** (se lanza como un proceso) o una **función** del mismo proceso (`todo`).

El temporizador no usa `setInterval`: cada minuto calcula la espera hasta el siguiente segundo 00 con el reloj real, por lo que **se autocorrige** y no acumula desviaciones. En ese instante revisa qué tareas corresponden y las ejecuta.

```
npm install pols-task-executor
```

Requiere Node.js 18 o superior.

## Uso básico

```ts
import { PTaskExecutor } from 'pols-task-executor'

const executor = new PTaskExecutor({
	tasks: [
		// Una función del mismo proceso, cada 10 minutos
		{
			id: 'limpieza',
			schedule: { every: 10 },
			todo: async ({ signal }) => {
				await limpiarTemporales({ signal })
			}
		},
		// Un comando de shell, de lunes a viernes a las 08:30
		{
			id: 'respaldo',
			schedule: { hours: [8], minutes: [30], weekDays: [1, 2, 3, 4, 5] },
			command: 'node scripts/respaldo.js --completo',
			workPath: '/opt/app'
		}
	]
})

executor.start()   // empieza a revisar las tareas
// ...
executor.stop()    // deja de revisarlas (no detiene tareas en ejecución)
```

Una tarea **sin** `schedule` no se ejecuta sola: solo con `executor.runTask(id)`.

## Tipos de tarea

Cada tarea declara `command` **o** `todo`, nunca ambos ni ninguno (si no, `set()` lanza un error).

### `command`: proceso de shell

```ts
{ command: 'node script.js --opcion "con espacios"', workPath: '/ruta', shell: false }
```

- Se divide en ejecutable y argumentos (con comillas). Las variables `$VAR` se expanden con `process.env`.
- Los **operadores de shell** (`&&`, `|`, `>`, `;`), los globs (`*.js`) y los comentarios **no se interpretan**: la tarea falla con un error claro en lugar de ejecutarse mal. Si los necesitas, usa `shell: true`, que ejecuta el comando dentro de una shell (`cmd.exe` en Windows, `sh` en Linux/macOS, con sus distintas sintaxis). No uses `shell: true` con comandos que incluyan datos externos sin sanear.
- `workPath` define el directorio de trabajo.

### `todo`: función en el mismo proceso

```ts
{
	schedule: { every: 10 },
	todo: async function (context) {
		const { executor, task, type, signal } = context
		// this === executor (solo en funciones normales, no en flecha)
	}
}
```

- Puede ser síncrona o asíncrona. El valor que devuelva se ignora.
- Si lanza un error o rechaza su promesa, la ejecución termina con error (se registra en el log y `onAfterExecute` recibe `error: true`). Un error nunca tumba el temporizador ni afecta a otras tareas.
- Recibe un contexto `{ executor, task, type, signal }`:
  - `executor`: el ejecutor (útil en funciones flecha, que no tienen `this`).
  - `task`: la tarea (`PTaskSystem`) con su estado.
  - `type`: `AUTOMATIC` (por programación) o `MANUAL` (`runTask`).
  - `signal`: `AbortSignal` que se aborta al pedir detener la tarea (ver [Detener tareas](#detener-tareas)).
- `workPath` y `shell` no aplican a funciones; declararlos lanza un error.

## Programación (`schedule`)

Puede ser un objeto o un arreglo de objetos (la tarea se ejecuta si **alguno** coincide). Todo se evalúa en **hora local** del sistema, sin opción de zona horaria.

```ts
// Cada N minutos, contados desde startTime (o 00:00 si no se indica)
{ every: 15, startTime: '08:00', endTime: '18:00' }

// A horas y minutos concretos (producto cartesiano)
{ hours: [9, 15], minutes: [0, 30] }
```

Filtros opcionales para cualquiera de las dos formas:

| Campo | Valores |
|---|---|
| `months` | 1 a 12 |
| `days` | 1 a 31 (día del mes) |
| `weekDays` | 0 (domingo) a 6 (sábado) |
| `validity.startDate` / `validity.endDate` | vigencia de la programación |

Puntos a tener en cuenta:

- `months`, `days` y `weekDays` se combinan con **AND**. Si indicas `days` y `weekDays`, la tarea solo corre cuando se cumplen ambos (cron usa OR).
- Una fecha sin hora equivale a las **00:00** de ese día. Esto incluye `endDate`: con `endDate: '2030-12-31'` la tarea deja de ejecutarse al empezar ese día. Para incluirlo, indica la hora: `'2030-12-31 23:59'`.
- `startTime` no puede ser posterior a `endTime`. Los rangos que cruzan la medianoche no se soportan: divídelos en dos programaciones (`22:00`-`23:59` y `00:00`-`06:00`).
- Una programación inválida lanza un error al registrar la tarea (`set()` o el constructor), no al ejecutarla. `set()` es atómico: si una tarea es inválida, no se registra ninguna de las recibidas.
- Si una tarea sigue en ejecución cuando le toca de nuevo, esa ejecución se **omite** y se registra un aviso. Nunca hay dos ejecuciones simultáneas de la misma tarea.

### Qué pasa si el reloj o el proceso se detienen

El temporizador evalúa **solo el minuto actual** cuando despierta; no recupera lo que se perdió:

- **Suspensión o bloqueo.** Si el equipo se suspende, o el bucle de eventos queda bloqueado varios minutos, las ejecuciones de ese tramo **se pierden** y no se lanzan al volver. Con `every: 1` y un bloqueo de 10 minutos, las ejecuciones saltan de las 00:02 a las 00:12. Si una tarea no puede perderse, hay que ejecutarla manualmente con `runTask` al detectar el hueco.
- **Reloj hacia atrás** (por ejemplo, una corrección de NTP). Un minuto ya evaluado no se vuelve a evaluar, así que no se duplican ejecuciones.
- **Cambio de horario de verano** (solo si la hora local del sistema lo tiene):
  - *Adelanto* (02:00 pasa a 03:00): las tareas programadas dentro de la hora que no existe no se ejecutan ese día. Una tarea `hours: [2], minutes: [30]` no corre.
  - *Retroceso* (la hora 01:00-01:59 ocurre dos veces): la segunda pasada de esa hora **se omite completa**; una tarea `every: 15` pierde 4 ejecuciones ese día, y las de hora fija corren solo en la primera pasada.
  - Si necesitas un comportamiento predecible, ejecuta el proceso con la zona horaria `UTC` (variable de entorno `TZ=UTC`) o programa fuera de las horas de cambio.
  - Es una decisión consciente: lo que sería correcto depende del uso (una tarea de hora fija no debería correr dos veces, pero una periódica no debería perder ejecuciones) y se prefirió no imponer una de las dos.

## Avisar de ejecuciones demasiado largas

`expectedDuration` indica, en minutos (entero), cuánto debería durar como máximo una ejecución. Si se supera, se escribe un aviso en el log y otro **cada minuto** mientras siga en curso:

```ts
{ id: 'informe', schedule: { hours: [2], minutes: [0] }, command: 'node informe.js', expectedDuration: 5 }
```

```
Tarea informe lleva 5 minutos en ejecución (duración esperada: 5)
Tarea informe lleva 6 minutos en ejecución (duración esperada: 5)
Tarea informe lleva 7 minutos en ejecución (duración esperada: 5)
```

Los avisos son de nivel `warning` y **solo informan**: no detienen la tarea, no la marcan como terminada ni permiten una segunda ejecución a la vez. Se cancelan solos cuando la ejecución termina, por cualquier motivo, y cada ejecución cuenta desde su propio inicio. Sirve para tareas de comando y de función. Un valor que no sea un entero mayor o igual a 1 lanza un error al registrar la tarea.

## Eventos

```ts
executor.onBeforeExecute = ({ task, type }) => { /* antes de ejecutar */ }
executor.onAfterExecute = ({ task, type, code, error, killed }) => { /* al terminar */ }
executor.onStd = ({ task, type, data }) => { /* salida de un comando */ }
```

- `onAfterExecute` se dispara exactamente una vez por ejecución, también si el comando no pudo lanzarse. `code` es el código de salida (`null` si el proceso terminó por una señal; 0 o 1 en funciones), `error` indica si falló y `killed` si fue detenida con `stopTask`/`removeTask`.
- `onStd` (solo comandos) recibe **una línea completa** por llamada, con `type` `OUT` o `ERROR`. Las líneas vacías se omiten y se conserva la sangría.
- Un error dentro de un manejador se registra en el log y no interrumpe nada.

## Administrar tareas

```ts
executor.set({ id: 'x', todo: () => {} })  // registra o reemplaza (por id)
executor.removeTask('x')                   // elimina; si está en ejecución, pide detenerla
executor.runTask('x')                      // ejecución manual: false si ya está en ejecución
executor.tasks                             // tareas registradas, por id
executor.status                            // RUNNING | STOPPED
```

Cada tarea (`PTaskSystem`) expone `status` (`RUNNING`/`REPOSE`), `runningStart`, `runningEnd` y `duration` (ms de la última ejecución).

## Detener tareas

```ts
const stopped = await executor.stopTask('x', { gracePeriod: 5000 })
```

Resuelve `true` si la tarea terminó y `false` si no estaba en ejecución o no terminó dentro de `gracePeriod`. Si ya había una detención en curso, la nueva llamada espera el mismo resultado.

- **Comandos:** se termina el proceso **y todos sus descendientes**. En Linux/macOS se envía SIGTERM y, pasado `gracePeriod`, SIGKILL (requiere `pgrep`, presente en procps y macOS). En Windows se usa `taskkill /F /T`, siempre forzado.
- **Funciones:** una función no se puede matar, solo **pedirle que termine** abortando su `signal`. La función debe atenderlo:

```ts
todo: async ({ signal }) => {
	const respuesta = await fetch(url, { signal })      // fetch lo atiende solo
	for (const fila of filas) {
		signal.throwIfAborted()                         // o comprobarlo entre pasos
		await procesar(fila)
	}
}
```

  Si la función termina tras el aborto (devolviendo, o lanzando `signal.reason` / un `AbortError`), la detención se registra como tal y `onAfterExecute` llega con `killed: true`. Si **ignora** la señal, `stopTask` resuelve `false` pasado `gracePeriod` y la tarea **sigue en `RUNNING`** hasta que la función termine por su cuenta; entonces `onAfterExecute` llega con `killed: true`. Es lo que ocurre realmente, y evita que dos ejecuciones de la misma tarea se solapen. Una función que nunca termina bloquea su tarea hasta reiniciar el proceso.

`removeTask` sobre una tarea en ejecución hace lo mismo y elimina la tarea para que no vuelva a programarse.

## Log

```ts
import { PLogger } from 'pols-logger'
const executor = new PTaskExecutor({ logger: new PLogger(/* ... */), tasks: [] })
executor.logger = otroLogger   // se puede cambiar después
```

Sin logger, el ejecutor no escribe nada. La revisión periódica se registra en nivel `debug`.

## Migración desde 1.x

La versión 2.0.0 incluye cambios incompatibles:

- **`command` ya no acepta funciones.** Cambia `command: () => ...` por `todo: () => ...` (ahora recibe un contexto con `signal`). Declarar ambos, o ninguno, lanza un error.
- **Imports profundos bloqueados.** Solo se puede importar `pols-task-executor`; `pols-task-executor/dist/...` ya no resuelve (campo `exports`).
- **Tipos `| null`.** En `PTaskSystem`, `runningStart`, `runningEnd`, `duration`, `process` y `stopping` son `T | null` (antes opcionales). `onAfterExecute` recibe `code: number | null`.
- **`onStd` por línea.** Antes recibía chunks arbitrarios; ahora una línea completa por llamada, sin líneas vacías.
- **Validación anticipada.** Una programación inválida, o un `startTime` posterior a `endTime`, lanza un error en `set()` o el constructor, en lugar de registrarse en el log cada minuto.
- **Rangos nocturnos rechazados.** `startTime` > `endTime` ya no se acepta (ver arriba cómo dividirlos).
- **Comandos con operadores.** `&&`, `|`, `>`, `;` y globs ya no se descartan en silencio: la tarea falla con un error. Usa `shell: true`.
- **`stopTask` / `removeTask`** terminan todo el árbol de procesos y también funcionan con tareas de tipo función.
- **Ejecución:** las tareas arrancan unos 50 ms después del segundo 00 (antes 500 ms), `start()` dos veces ya no duplica el temporizador y `start()`/`stop()` devuelven `boolean`.

## Desarrollo

```
npm test        # compila y ejecuta las pruebas (Node 22 o superior)
npm run build
```

Las pruebas usan el ejecutor integrado de Node (`node:test`) con relojes simulados. En Linux/macOS aún no se han ejecutado de forma nativa.
