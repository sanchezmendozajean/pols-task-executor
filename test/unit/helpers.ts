import { mock } from 'node:test'
import path from 'path'
import { PLogger } from 'pols-logger'
import { PTaskExecutor, PTaskDeclaration } from '../../src/index'

/** Cede el control al bucle de eventos (no depende de setTimeout, por lo que funciona con el reloj simulado) */
export const flush = () => new Promise<void>(resolve => setImmediate(resolve))

/** Espera real (no usar con el reloj simulado activo) */
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export const waitFor = async (condition: () => boolean, timeout = 8000, message = 'condición') => {
	const start = Date.now()
	while (!condition()) {
		if (Date.now() - start > timeout) throw new Error(`Tiempo de espera agotado esperando: ${message}`)
		await sleep(20)
	}
}

export const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

export type PLogEntry = { level: string, description?: string, body?: unknown }

/** Logger que guarda todo lo que recibe, para poder hacer afirmaciones sobre él */
export const makeLogger = () => {
	const entries: PLogEntry[] = []
	const add = (level: string) => (params: { description?: string, body?: unknown }) => {
		entries.push({ level, description: params.description, body: params.body })
	}
	const logger = {
		info: add('info'),
		warning: add('warning'),
		error: add('error'),
		debug: add('debug'),
		system: add('system'),
	} as unknown as PLogger

	return {
		logger,
		entries,
		find: (level: string, text: string) => entries.filter(e => e.level == level && e.description?.includes(text)),
	}
}

/** Ruta del script de apoyo (compilado junto con las pruebas), con "/" para que shell-quote no la interprete */
const CHILD = path.join(__dirname, 'fixtures', 'child.js').replace(/\\/g, '/')

/** Comando que ejecuta el script de apoyo en uno de sus modos (ver fixtures/child.ts) */
export const childCommand = (...args: (string | number)[]) => `node "${CHILD}" ${args.join(' ')}`

export type PRecordedRun = { id: string, minute: number }

/**
 * Ejecuta el reloj simulado minuto a minuto: reemplaza `setTimeout` y `Date`, y avanza el tiempo para que el
 * temporizador del ejecutor se dispare en cada uno de los `minutes` minutos que empiezan en `firstMinute`.
 * Devuelve, por tarea, los minutos (contados desde `firstMinute`) en que se ejecutó.
 */
export const runClock = async (
	executor: PTaskExecutor,
	firstMinute: Date,
	minutes: number,
	beforeEachMinute?: (minute: number) => void
) => {
	const runs: Record<string, number[]> = {}
	const first = firstMinute.getTime()
	let current = 0
	const previous = executor.onBeforeExecute

	mock.timers.enable({ apis: ['setTimeout', 'Date'], now: first - 30_000 })
	try {
		/* Se conserva el manejador que ya tuviera el ejecutor (la prueba puede estar observando lo mismo) */
		executor.onBeforeExecute = (params) => {
			(runs[params.task.id] ??= []).push(current)
			previous?.call(executor, params)
		}
		executor.start()

		/* Primer disparo: 30 s + el margen de 50 ms después del segundo 00 */
		for (current = 0; current < minutes; current++) {
			beforeEachMinute?.(current)
			mock.timers.tick(current == 0 ? 30_050 : 60_000)
			await flush()
		}
	} finally {
		executor.stop()
		executor.onBeforeExecute = previous
		mock.timers.reset()
	}
	return runs
}

export const noop = () => { }

/** Crea una tarea de tipo función que no hace nada */
export const fnTask = (id: string, schedule: PTaskDeclaration['schedule']): PTaskDeclaration => ({ id, schedule, command: noop })
