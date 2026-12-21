import { rules, PRules } from 'pols-validator'
import { spawn, sync as spawnSync } from 'cross-spawn'
import * as crypto from 'crypto'
import * as shellQuote from 'shell-quote'
import { PLogger, PLoggerLogParams } from 'pols-logger'
import { PDate } from 'pols-date'
import * as readline from 'readline'
import os from 'os'

/* pols-validator necesita conocer la clase de fecha para validar fechas */
PRules.PDateClass = PDate

/** Contexto que recibe una función `todo` al ejecutarse */
export type PTodoContext = {
	/** Ejecutor que la lanzó (útil en funciones flecha, que no tienen `this`) */
	executor: PTaskExecutor
	task: PTaskSystem
	type: PTypeOfExecution
	/**
	 * Se aborta cuando se pide detener la tarea (`stopTask` o `removeTask`). Una función no se puede matar: debe
	 * atender la señal y terminar (ej. `fetch(url, { signal })`, o rechazar con `signal.reason`).
	 */
	signal: AbortSignal
}

/**
 * Función que ejecuta una tarea (`todo`). Puede ser síncrona o asíncrona; el valor que devuelva se ignora. Si lanza un
 * error o rechaza su promesa, la ejecución termina con error. Se invoca con el ejecutor como `this` y el contexto como
 * primer argumento.
 */
export type PTodo = (this: PTaskExecutor, context: PTodoContext) => unknown

/** Lo que ejecuta una tarea ya registrada: un comando (string) o una función (`todo`) */
export type PCommand = string | PTodo

export enum PStdType {
	OUT = 'OUT',
	ERROR = 'ERROR'
}

export enum PTypeOfExecution {
	AUTOMATIC = 'AUTOMATIC',
	MANUAL = 'MANUAL',
}

export enum PTaskExecutorStatuses {
	RUNNING = 'RUNNING',
	STOPPED = 'STOPPED'
}

type PTaskDeclarationBase = {
	id?: string
	/** Sin programación la tarea solo se puede ejecutar manualmente con `runTask` */
	schedule?: PSchedule | PSchedule[]
	/**
	 * Duración máxima esperada, en minutos (entero positivo). Si la ejecución la supera se escribe un aviso en el log, y
	 * otro cada minuto mientras siga en ejecución ("lleva 5 minutos", "lleva 6 minutos"...). Solo avisa: no detiene ni
	 * altera la tarea.
	 */
	expectedDuration?: number
}

/** Tarea que ejecuta un comando como un proceso */
export type PTaskCommandDeclaration = PTaskDeclarationBase & {
	/** Comando a ejecutar: ejecutable y argumentos (ej. `node script.js --opcion`) */
	command: string
	workPath?: string
	/** Ejecuta el comando dentro de una shell, permitiendo pipes, "&&", redirecciones, etc. Por defecto false */
	shell?: boolean
	todo?: never
}

/** Tarea que ejecuta una función dentro del mismo proceso */
export type PTaskTodoDeclaration = PTaskDeclarationBase & {
	todo: PTodo
	command?: never
	workPath?: never
	shell?: never
}

/** Una tarea ejecuta un comando (`command`) o una función (`todo`), pero no ambos */
export type PTaskDeclaration = PTaskCommandDeclaration | PTaskTodoDeclaration

export type PTaskParams = {
	tasks?: PTaskDeclaration[]
	logger?: PLogger
}

export enum PTaskStatuses {
	RUNNING = 'RUNNING',
	REPOSE = 'REPOSE',
}

export class PTaskSystem {
	id!: string
	schedule?: PSchedule | PSchedule[]
	command!: PCommand
	workPath?: string
	shell?: boolean
	/** Duración máxima esperada en minutos (ver `PTaskDeclaration.expectedDuration`) */
	expectedDuration?: number
	/** Temporizador de los avisos de ejecución prolongada; solo existe mientras la tarea está en ejecución */
	slowTimer: ReturnType<typeof setTimeout> | null = null
	/** Programación ya validada y normalizada (se calcula en `set`) */
	compiledSchedules: PSchedule[] = []
	status: PTaskStatuses = PTaskStatuses.REPOSE
	runningStart: PDate | null = null
	runningEnd: PDate | null = null
	/** Duración de la última ejecución en milisegundos */
	duration: number | null = null
	process: ReturnType<typeof spawn> | null = null
	/** Solo en tareas de tipo función en ejecución: permite pedirle que termine (ver `PTodoContext.signal`) */
	abortController: AbortController | null = null
	/** Solicitud de detención en curso (ver `PTaskExecutor.stopTask`) */
	stopping: { promise: Promise<boolean>, resolve: (stopped: boolean) => void } | null = null

	toJSON() {
		return {
			...this,
			compiledSchedules: undefined,
			process: undefined,
			slowTimer: undefined,
			abortController: undefined,
			stopping: undefined
		}
	}
}

/**
 * Programación de una tarea. Todas las fechas y horas se interpretan en la **hora local** del sistema donde corre el
 * proceso (no hay opción de zona horaria).
 *
 * Los filtros `months`, `days` y `weekDays` se combinan con **AND**: si se indican `days` y `weekDays` la tarea solo se
 * ejecuta cuando se cumplen ambos (a diferencia de cron, que usa OR entre día del mes y día de la semana).
 */
export type PSchedule = {
	/** Vigencia de la programación. Una fecha sin hora equivale a las 00:00 de ese día (también `endDate`) */
	validity?: {
		startDate?: string | PDate | Date
		endDate?: string | PDate | Date
	}
	/** Días de la semana, 0 (domingo) a 6 (sábado) */
	weekDays?: number[]
	/** Días del mes, 1 a 31 */
	days?: number[]
	/** Meses, 1 a 12 */
	months?: number[]
} & ({
	minutes?: number[]
	hours?: number[]
} | {
	every: number
	startTime?: string
	endTime?: string
})

/** Marca de tiempo de una fecha. Lanza un error si la fecha es inválida (en lugar de comparar con `undefined`) */
const timestampOf = (date: PDate) => {
	const timestamp = date.timestamp
	if (timestamp == null) throw new Error('Fecha inválida')
	return timestamp
}

/** Convierte un error capturado (de tipo desconocido) en un valor aceptado por el logger */
const errorBody = (error: unknown) => error instanceof Error ? error : String(error)

const finishTask = (task: PTaskSystem) => {
	if (task.slowTimer) {
		clearTimeout(task.slowTimer)
		task.slowTimer = null
	}
	task.status = PTaskStatuses.REPOSE
	task.runningEnd = new PDate
	task.duration = task.runningStart ? timestampOf(task.runningEnd) - timestampOf(task.runningStart) : null
}

/** Procesos descendientes de `pid` (los más profundos primero), usando `pgrep`. Solo para Linux/macOS */
const getDescendants = (pid: number): number[] => {
	const output = spawnSync('pgrep', ['-P', pid.toString()], { encoding: 'utf8' }).stdout
	const children = (output ?? '').toString().split(/\s+/).map(Number).filter(Number.isInteger).filter(Boolean)
	return children.flatMap(child => [...getDescendants(child), child])
}

/**
 * Termina un proceso junto con todos sus descendientes (el comando puede lanzar a su vez otros procesos).
 * - Windows: `taskkill /F /T` (siempre forzado, no existe una señal equivalente a SIGTERM para procesos de consola).
 * - Linux/macOS: se toma la lista de descendientes antes de enviar la señal (al morir el padre los hijos quedarían
 *   huérfanos y no se podrían encontrar) y se envía la señal a todos.
 */
const killTree = (pid: number, signal: NodeJS.Signals) => {
	if (os.platform() == 'win32') {
		const killer = spawn('taskkill', ['/F', '/T', '/PID', pid.toString()], { stdio: 'ignore' })
		killer.on('error', () => {
			try { process.kill(pid) } catch { /* el proceso ya terminó */ }
		})
		return
	}
	for (const target of [...getDescendants(pid), pid]) {
		try { process.kill(target, signal) } catch { /* el proceso ya terminó */ }
	}
}

/**
 * Convierte un comando en ejecutable + argumentos. Las variables ($VAR) se expanden con el entorno actual.
 * Si el comando contiene operadores de shell (&&, |, >, ;), globs o comentarios, lanza un error en lugar de
 * ignorarlos en silencio (para eso existe la opción `shell: true` de la tarea).
 */
const parseCommand = (command: string) => {
	const parsed = shellQuote.parse(command, process.env as Record<string, string>)
	const unsupported = parsed.filter(v => typeof v != 'string')
	if (unsupported.length) {
		const found = unsupported.map(v => {
			if ('op' in v) return v.op == 'glob' ? (v as { pattern: string }).pattern : v.op
			return '#'
		}).join(' ')
		throw new Error(`El comando contiene elementos de shell no soportados (${found}). Use "shell: true" en la tarea para ejecutarlo en una shell`)
	}
	if (!parsed.length) throw new Error('El comando está vacío')
	return parsed as string[]
}

/** Valida la duración esperada de una tarea (minutos, entero positivo) */
const resolveExpectedDuration = (id: string, value: unknown) => {
	if (value == null) return undefined
	if (typeof value != 'number' || !Number.isInteger(value) || value < 1) {
		throw new Error(`La propiedad "expectedDuration" de la tarea ${id} debe ser un número entero de minutos mayor o igual a 1`)
	}
	return value
}

/**
 * Avisa en el log cuando la ejecución supera `expectedDuration`, y de nuevo cada minuto mientras siga en curso. Solo
 * informa: no detiene la tarea ni cambia su estado. El temporizador no mantiene vivo el proceso y `finishTask` lo cancela.
 */
const watchDuration = (pTaskExecutor: PTaskExecutor, task: PTaskSystem) => {
	const expected = task.expectedDuration
	if (!expected) return

	const warn = (minutes: number) => {
		pTaskExecutor.log.warning({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} lleva ${minutes} ${minutes == 1 ? 'minuto' : 'minutos'} en ejecución (duración esperada: ${expected})` })
		task.slowTimer = setTimeout(() => warn(minutes + 1), 60_000)
		task.slowTimer.unref?.()
	}
	task.slowTimer = setTimeout(() => warn(expected), expected * 60_000)
	task.slowTimer.unref?.()
}

/** Determina qué ejecuta la tarea (comando o función) y valida que la declaración sea coherente */
const resolveCommand = (id: string, declaration: PTaskDeclaration): PCommand => {
	const { command, todo, workPath, shell } = declaration as { command?: unknown, todo?: unknown, workPath?: unknown, shell?: unknown }

	if (command != null && todo != null) {
		throw new Error(`La tarea ${id} no puede tener "command" y "todo" a la vez`)
	}
	if (todo != null) {
		if (typeof todo != 'function') throw new Error(`La propiedad "todo" de la tarea ${id} debe ser una función`)
		if (workPath != null || shell != null) {
			throw new Error(`La tarea ${id} usa "todo": "workPath" y "shell" solo aplican a las tareas de tipo comando ("command")`)
		}
		return todo as PTodo
	}
	if (typeof command == 'function') {
		throw new Error(`La tarea ${id} usa una función en "command". Desde la versión 2 las funciones se declaran con "todo"`)
	}
	if (typeof command != 'string') {
		throw new Error(`La tarea ${id} debe tener "command" (comando) o "todo" (función)`)
	}
	return command
}

const run = (pTaskExecutor: PTaskExecutor, task: PTaskSystem, typeOfExecution: PTypeOfExecution) => {
	task.status = PTaskStatuses.RUNNING
	task.runningStart = new PDate
	task.runningEnd = null
	task.process = null

	pTaskExecutor.log.info({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} iniciada` })
	watchDuration(pTaskExecutor, task)

	try {
		pTaskExecutor.onBeforeExecute?.({ task, type: typeOfExecution })

		if (typeof task.command == 'string') {
			const process = task.shell
				? spawn(task.command, [], { cwd: task.workPath, stdio: 'pipe', shell: true })
				: ((args) => spawn(args[0], args.slice(1), { cwd: task.workPath, stdio: 'pipe' }))(parseCommand(task.command))

			task.process = process

			/* Un error en el manejador del evento no debe tumbar el proceso */
			const emitStd = (type: PStdType, data: string) => {
				try {
					pTaskExecutor.onStd?.({ task, type, data })
				} catch (error) {
					pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} dio error en el evento "onStd"`, body: errorBody(error) })
				}
			}

			/* Cierre de la ejecución. Se garantiza que ocurra una sola vez (por "close" o por un fallo al lanzar el proceso) */
			let ended = false
			const end = (code: number | null, error: boolean) => {
				if (ended) return
				ended = true

				if (task.status == PTaskStatuses.RUNNING) {
					finishTask(task)
					pTaskExecutor.log.info({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} finalizada (Exitcode ${code})` })
				}

				const stopping = task.stopping
				try {
					pTaskExecutor.onAfterExecute?.({ task, type: typeOfExecution, code, error, killed: !!stopping })
				} catch (error) {
					pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} dio error en el evento "onAfterExecute"`, body: errorBody(error) })
				}
				stopping?.resolve(true)
			}

			process.on('close', (code) => end(code, code != 0))

			process.on('error', (error) => {
				emitStd(PStdType.ERROR, error.message + '\n' + error.stack)
				pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} dio error`, body: errorBody(error) })

				/* Sin pid el proceso nunca se lanzó (ej. ENOENT) y no hay garantía de que llegue el evento "close" */
				if (process.pid == null) end(1, true)
			})

			/* readline entrega la salida línea por línea (un chunk puede traer varias líneas, o cortar una a la mitad) */
			for (const [stream, type] of [[process.stdout, PStdType.OUT], [process.stderr, PStdType.ERROR]] as const) {
				readline.createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
					line = line.trimEnd()
					if (line) emitStd(type, line)
				})
			}
		} else {
			const command = task.command
			const controller = new AbortController()
			task.abortController = controller
			const context: PTodoContext = { executor: pTaskExecutor, task, type: typeOfExecution, signal: controller.signal }

			/* Promise.resolve().then captura tanto errores síncronos como funciones que no retornan una promesa */
			Promise.resolve().then(() => {
				/* Si se pidió detener la tarea antes de que arrancara, la función no llega a ejecutarse */
				controller.signal.throwIfAborted()
				return command.call(pTaskExecutor, context)
			}).then(() => {
				finishTask(task)
				pTaskExecutor.log.info({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} finalizada` })
				return false
			}, (error: unknown) => {
				finishTask(task)
				/* Rechazar con la razón del aborto es la forma correcta de atender la señal: es una detención, no un fallo */
				const stopped = controller.signal.aborted && (error === controller.signal.reason || (error as Error | undefined)?.name == 'AbortError')
				if (stopped) {
					pTaskExecutor.log.info({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} detenida` })
				} else {
					pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} finalizada con error`, body: errorBody(error) })
				}
				return true
			}).then((hasError) => {
				if (task.abortController === controller) task.abortController = null

				const stopping = task.stopping
				try {
					pTaskExecutor.onAfterExecute?.({ task, type: typeOfExecution, code: hasError ? 1 : 0, error: hasError, killed: controller.signal.aborted })
				} catch (error) {
					pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} dio error en el evento "onAfterExecute"`, body: errorBody(error) })
				}
				stopping?.resolve(true)
			})
		}
	} catch (error) {
		finishTask(task)
		pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} finalizada con error`, body: errorBody(error) })
		try {
			pTaskExecutor.onAfterExecute?.({ task, type: typeOfExecution, code: 1, error: true, killed: false })
		} catch (error) {
			pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} dio error en el evento "onAfterExecute"`, body: errorBody(error) })
		}
	}
}

/**
 * Valida y normaliza la programación de una tarea. Se ejecuta una sola vez, al registrar la tarea (no en cada minuto).
 * Lanza un error si algún elemento tiene un formato incorrecto.
 */
const compileSchedules = (id: string, schedule: PTaskDeclaration['schedule']): PSchedule[] => {
	if (!schedule) return []
	const schedules = schedule instanceof Array ? schedule : [schedule]

	const compiled: PSchedule[] = []
	for (const [i, item] of schedules.entries()) {
		if (!item) continue

		const validationResult = rules({ label: 'schedule', required: true }).isObject({
			validity: rules().isObject({
				startDate: rules().isDateTime(),
				endDate: rules().isDateTime(),
			}),
			weekDays: rules().isArray(i => rules({ label: `Elemento ${i}` }).floor().isGte(0).isLte(6)),
			days: rules().isArray(i => rules({ label: `Elemento ${i}` }).floor().isGte(1).isLte(31)),
			months: rules().isArray(i => rules({ label: `Elemento ${i}` }).floor().isGte(1).isLte(12)),
			minutes: rules().isArray(i => rules({ label: `Elemento ${i}` }).floor().isGte(0).isLte(59)),
			hours: rules().isArray(i => rules({ label: `Elemento ${i}` }).floor().isGte(0).isLte(23)),
			every: rules().floor().isGt(0),
			startTime: rules().isTime(),
			endTime: rules().isTime(),
		}).validate<PSchedule>(item)
		if (validationResult.error == true) {
			throw new Error(`La propiedad 'schedule' del elemento '${i}' (ID ${id}) no tiene un formato de programación correcta: ${validationResult.messages}`)
		}
		const sanitized = validationResult.sanitized

		/* El rango horario de "every" no puede cruzar la medianoche (se debe dividir en dos programaciones) */
		if ('every' in sanitized && sanitized.every && sanitized.endTime) {
			const reference = new PDate
			const start = reference.clone()!.setClockTime(sanitized.startTime ?? '00:00:00')
			const end = reference.clone()!.setClockTime(sanitized.endTime)
			if (start.isInvalidDate || end.isInvalidDate) {
				throw new Error(`Las propiedades 'startTime' y 'endTime' del elemento '${i}' (ID ${id}) no tienen un formato de hora válido`)
			}
			if (timestampOf(start) > timestampOf(end)) {
				throw new Error(`La propiedad 'startTime' del elemento '${i}' (ID ${id}) no puede ser posterior a 'endTime'. Los rangos que cruzan la medianoche no están soportados, divídalos en dos programaciones`)
			}
		}

		compiled.push(sanitized)
	}
	return compiled
}

/**
 * Margen (ms) con el que el temporizador despierta después del segundo 00. setTimeout puede disparar uno o dos
 * milisegundos antes de lo pedido; el margen evita evaluar el minuto anterior. Si aun así despertara antes, el
 * siguiente temporizador se calcula desde el reloj real y vuelve a disparar unos milisegundos después (ver `lastTick`).
 */
const TIMER_MARGIN_MS = 50

const onInterval = (pTaskExecutor: PTaskExecutor, execute: boolean) => {
	const now = new PDate

	/* "now" es la fecha actual, siempre válida: sus partes nunca son undefined */
	const interval = 1000 * (60 - now.second!) - now.millisecond! + TIMER_MARGIN_MS

	/* Define el temporizador para que se ejecute en el segundo cero del siguiente minuto */
	pTaskExecutor.idTimer = setTimeout(
		() => onInterval(pTaskExecutor, true),
		interval
	)

	if (!execute) return

	/*
	 * Minuto que se está evaluando: el instante actual sin segundos ni milisegundos (el temporizador despierta unos
	 * milisegundos después del segundo 00, ese margen no debe participar en las comparaciones).
	 */
	const tick = now.clone()!
	tick.second = 0
	tick.millisecond = 0
	const tickTimestamp = timestampOf(tick)

	/* Evita evaluar dos veces el mismo minuto (por ejemplo si el reloj del sistema se atrasa) */
	if (pTaskExecutor.lastTick != null && tickTimestamp <= pTaskExecutor.lastTick) return
	pTaskExecutor.lastTick = tickTimestamp

	pTaskExecutor.log.debug({ label: 'TASK-EXECUTOR', description: 'Revisando tareas a ejecutar' })
	for (const task of Object.values(pTaskExecutor.tasks)) {
		/* Un error con una tarea no debe impedir la revisión de las demás ni tumbar el proceso */
		try {
			checkTask(pTaskExecutor, task, tick)
		} catch (error) {
			pTaskExecutor.log.error({ label: 'TASK-EXECUTOR', description: `Error al revisar la tarea ${task.id}`, body: errorBody(error) })
		}
	}
}

/** Evalúa si la tarea debe ejecutarse en el minuto `tick` y, de ser así, la ejecuta */
const checkTask = (pTaskExecutor: PTaskExecutor, task: PTaskSystem, tick: PDate) => {
	if (!task.compiledSchedules.length) return

	/* "tick" es un instante real y válido: sus partes nunca son undefined */
	const tickTimestamp = timestampOf(tick)
	const month = tick.month!, day = tick.day!, weekDay = tick.weekDay!, hour = tick.hour!, minute = tick.minute!

	let success = false
	for (const schedule of task.compiledSchedules) {
		/* Se verifica la vigencia de la programación */
		const startDateValue = schedule.validity?.startDate
		if (startDateValue) {
			const startDate = new PDate(startDateValue)
			if (startDate.isInvalidDate || timestampOf(startDate) > tickTimestamp) continue
		}
		const endDateValue = schedule.validity?.endDate
		if (endDateValue) {
			const endDate = new PDate(endDateValue)
			if (endDate.isInvalidDate || timestampOf(endDate) < tickTimestamp) continue
		}

		/* Se valida si se encuentra dentro del mes y días indicados */
		if (schedule.months?.length && !schedule.months.includes(month)) continue
		if (schedule.days?.length && !schedule.days.includes(day)) continue
		if (schedule.weekDays?.length && !schedule.weekDays.includes(weekDay)) continue

		if ('every' in schedule && schedule.every) {
			/* Ejecución del programa a cada cantidad de minutos */

			/* Se definen las horas de inicio y fin y se valida si se encuentra en el rango */
			const startTime = tick.clone()!.setClockTime(schedule.startTime ?? '00:00:00')
			if (startTime.isInvalidDate || tickTimestamp < timestampOf(startTime)) continue

			const endTime = startTime.clone()!.clearClockTime()
			if (schedule.endTime) {
				endTime.setClockTime(schedule.endTime)
			} else {
				endTime.addDay(1)
			}
			if (endTime.isInvalidDate || tickTimestamp > timestampOf(endTime)) continue

			/* Verifica si, de acuerdo a la cantidad indicada en every, la tarea se debe ejecutar */
			/* Si la diferencia no se pudiera calcular (null) NaN nunca es 0: la tarea no se ejecuta */
			if ((tick.minutesDifference(startTime, { integerOnly: true }) ?? NaN) % schedule.every != 0) continue
		} else if (('minutes' in schedule && schedule.minutes?.length) || ('hours' in schedule && schedule.hours?.length)) {
			if (schedule.hours?.length && !schedule.hours.includes(hour)) continue
			if (schedule.minutes?.length && !schedule.minutes.includes(minute)) continue
		} else {
			continue
		}
		success = true
		break
	}

	if (!success) return

	/* Si la ejecución anterior sigue en curso se omite, y se deja constancia */
	if (task.status == PTaskStatuses.RUNNING) {
		pTaskExecutor.log.warning({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} omitida: la ejecución anterior sigue en curso` })
		return
	}

	run(pTaskExecutor, task, PTypeOfExecution.AUTOMATIC)
}

export class PTaskExecutor {
	idTimer: ReturnType<typeof setTimeout> | null = null
	/** Timestamp del último minuto evaluado */
	lastTick?: number
	tasks: Record<string, PTaskSystem> = {}
	logger?: PLogger

	get status() {
		if (this.idTimer != null) {
			return PTaskExecutorStatuses.RUNNING
		} else {
			return PTaskExecutorStatuses.STOPPED
		}
	}

	onBeforeExecute?({ task, type }: { task: PTaskSystem, type: PTypeOfExecution }): void
	onAfterExecute?({ task, type, code, error, killed }: { task: PTaskSystem, type: PTypeOfExecution, code: number | null, error: boolean, killed: boolean }): void
	onStd?({ task, type, data }: { task: PTaskSystem, type: PStdType, data: string }): void

	constructor(params?: PTaskParams) {
		this.logger = params?.logger
		if (params?.tasks?.length) this.set(...params.tasks)
	}

	/**
	 * Registra o actualiza tareas. Valida todas antes de aplicar cambios (qué ejecutan y su programación): si alguna es
	 * inválida lanza un error y no se registra ninguna de las recibidas.
	 */
	set(...taskDeclarations: PTaskDeclaration[]) {
		const prepared = taskDeclarations.map(taskDeclaration => {
			const id = taskDeclaration.id ?? crypto.randomUUID()
			return { id, taskDeclaration, command: resolveCommand(id, taskDeclaration), expectedDuration: resolveExpectedDuration(id, taskDeclaration.expectedDuration), compiledSchedules: compileSchedules(id, taskDeclaration.schedule) }
		})

		const ids: string[] = []
		for (const { id, taskDeclaration, command, expectedDuration, compiledSchedules } of prepared) {
			const isNew = !this.tasks[id]

			const task = this.tasks[id] ?? new PTaskSystem
			if (isNew) {
				task.id = id
				task.status = PTaskStatuses.REPOSE
			}
			task.command = command
			task.workPath = taskDeclaration.workPath
			task.shell = taskDeclaration.shell
			task.expectedDuration = expectedDuration
			task.schedule = taskDeclaration.schedule
			task.compiledSchedules = compiledSchedules

			this.tasks[id] = task

			if (isNew && task.status == PTaskStatuses.REPOSE) {
				task.runningStart = null
				task.runningEnd = null
				task.duration = null
				task.process = null
			}
			ids.push(id)
		}
		return ids
	}

	start() {
		/* Evita crear un segundo temporizador (duplicaría las ejecuciones) */
		if (this.idTimer != null) return false
		this.log.system({ label: 'TASK-EXECUTOR', description: 'Sistema iniciado' })
		onInterval(this, false)
		return true
	}

	stop() {
		if (this.idTimer == null) return false
		clearTimeout(this.idTimer)
		this.idTimer = null
		this.log.system({ label: 'TASK-EXECUTOR', description: 'Sistema detenido' })
		return true
	}

	/**
	 * Elimina una tarea. Si está en ejecución se solicita su detención (ver `stopTask`) sin esperar el resultado: un
	 * comando se termina; a una función se le aborta el `signal` y, si no lo atiende, termina por su cuenta. En ambos
	 * casos la tarea ya no se vuelve a programar.
	 */
	removeTask(id: string) {
		const task = this.tasks[id]
		if (!task) return false

		if (task.status == PTaskStatuses.RUNNING) {
			this.stopTask(id).catch(error => {
				this.log.error({ label: 'TASK-EXECUTOR', description: `No se pudo detener la tarea ${id} al eliminarla`, body: errorBody(error) })
			})
		}

		delete this.tasks[id]
		return true
	}

	runTask(id: string) {
		const task = this.tasks[id]
		if (!task) throw new Error(`No existe tarea con id "${id}"`)
		if (task.status == PTaskStatuses.RUNNING) return false
		run(this, task, PTypeOfExecution.MANUAL)
		return true
	}

	/**
	 * Detiene una tarea en ejecución. Resuelve `true` cuando terminó, y `false` si la tarea no estaba en ejecución o no
	 * terminó dentro del tiempo esperado. Si ya hay una detención en curso, la nueva llamada espera ese mismo resultado.
	 *
	 * - **Comando:** se termina el proceso y todos sus descendientes. En Linux/macOS primero se envía SIGTERM y, si el
	 *   proceso sigue vivo pasado `gracePeriod` (ms, 5000 por defecto), SIGKILL; si pasado otro `gracePeriod` sigue sin
	 *   terminar, se resuelve `false`. En Windows el cierre es siempre forzado y se resuelve `false` si no termina en
	 *   `gracePeriod`.
	 * - **Función (`todo`):** no se puede matar, solo pedirle que termine abortando su `signal`. Si no termina en
	 *   `gracePeriod`, se resuelve `false` y la tarea **sigue en ejecución** (estado `RUNNING`, nunca habrá dos
	 *   ejecuciones simultáneas) hasta que la función termine por su cuenta; entonces `onAfterExecute` llega con
	 *   `killed: true`. Se puede volver a llamar a `stopTask` mientras tanto.
	 */
	async stopTask(id: string, { gracePeriod = 5000 }: { gracePeriod?: number } = {}): Promise<boolean> {
		const task = this.tasks[id]
		if (!task) throw new Error(`No existe tarea con id "${id}"`)
		const controller = task.abortController
		const pid = task.process?.pid
		if (task.status != PTaskStatuses.RUNNING || (!controller && !pid)) return false
		if (task.stopping) return task.stopping.promise

		const timers: ReturnType<typeof setTimeout>[] = []

		let resolvePromise!: (stopped: boolean) => void
		const promise = new Promise<boolean>(resolve => { resolvePromise = resolve })
		const stopping = {
			promise,
			resolve: (stopped: boolean) => {
				timers.forEach(clearTimeout)
				if (task.stopping === stopping) task.stopping = null
				resolvePromise(stopped)
			}
		}
		task.stopping = stopping

		if (controller) {
			/* Función: solo se le puede pedir que termine. Si no atiende la señal, la tarea sigue en ejecución */
			controller.abort()
			timers.push(setTimeout(() => {
				this.log.warning({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} sigue en ejecución ${gracePeriod} ms después de solicitar su detención: la función no atiende el "signal"` })
				stopping.resolve(false)
			}, gracePeriod))
			return stopping.promise
		}

		/* Comando (hay controller o pid, y aquí no hay controller). Plazo final: si el proceso no termina (el evento "close" resuelve la promesa antes) se da por fallida la detención */
		const processId = pid as number
		const giveUp = () => timers.push(setTimeout(() => {
			this.log.error({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} no pudo ser detenida` })
			stopping.resolve(false)
		}, gracePeriod))

		killTree(processId, 'SIGTERM')

		if (os.platform() == 'win32') {
			/* taskkill ya es forzado, no hay una segunda etapa */
			giveUp()
		} else {
			timers.push(setTimeout(() => {
				this.log.warning({ label: 'TASK-EXECUTOR', description: `Tarea ${task.id} no terminó tras ${gracePeriod} ms, se fuerza su cierre` })
				killTree(processId, 'SIGKILL')
				giveUp()
			}, gracePeriod))
		}

		return stopping.promise
	}

	private _log?: {
		info: (params: PLoggerLogParams) => void
		warning: (params: PLoggerLogParams) => void
		error: (params: PLoggerLogParams) => void
		debug: (params: PLoggerLogParams) => void
		system: (params: PLoggerLogParams) => void
	}

	/** Se crea una sola vez; cada método lee `this.logger` al invocarse, así que cambiar el logger sigue funcionando */
	get log() {
		return this._log ??= {
			info: (params: PLoggerLogParams) => this.logger?.info(params),
			warning: (params: PLoggerLogParams) => this.logger?.warning(params),
			error: (params: PLoggerLogParams) => this.logger?.error(params),
			debug: (params: PLoggerLogParams) => this.logger?.debug(params),
			system: (params: PLoggerLogParams) => this.logger?.system(params),
		}
	}
}