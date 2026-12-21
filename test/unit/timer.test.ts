import { afterEach, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { PTaskExecutor, PTaskExecutorStatuses } from '../../src/index'
import { fnTask, flush, makeLogger } from './helpers'

/**
 * Control manual del temporizador: `Date` simulado (se mueve con `setTime`) y `setTimeout`/`clearTimeout` reemplazados
 * para capturar la función programada y su espera, y poder dispararla en el instante que se quiera.
 */
const manualClock = (now: Date) => {
	mock.timers.enable({ apis: ['Date'], now: now.getTime() })

	const state = { callback: undefined as () => void, delay: undefined as number, active: 0, created: 0 }
	mock.method(globalThis, 'setTimeout', ((callback: () => void, delay: number) => {
		state.callback = callback
		state.delay = delay
		state.created++
		state.active++
		return state.created
	}) as never)
	mock.method(globalThis, 'clearTimeout', (() => { state.active-- }) as never)

	return {
		state,
		setTime: (date: Date) => mock.timers.setTime(date.getTime()),
		/** Dispara el temporizador en el instante indicado y deja terminar las tareas de tipo función */
		fire: async (date: Date) => {
			mock.timers.setTime(date.getTime())
			state.callback()
			await flush()
		},
	}
}

const at = (h: number, m: number, s: number, ms: number) => new Date(2030, 2, 4, h, m, s, ms)

afterEach(() => {
	mock.restoreAll()
	mock.timers.reset()
})

describe('temporizador', () => {
	const build = () => {
		const log = makeLogger()
		const executor = new PTaskExecutor({ logger: log.logger, tasks: [fnTask('t', { every: 1 })] })
		const runs: number[] = []
		executor.onBeforeExecute = () => { runs.push(Date.now()) }
		return { executor, runs, log }
	}

	test('despierta 50 ms después del segundo 00 del siguiente minuto', () => {
		const clock = manualClock(at(10, 0, 30, 250))
		build().executor.start()
		assert.equal(clock.state.delay, 29_750 + 50)
	})

	test('se autocorrige: la espera siempre se calcula desde el reloj real', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const { executor } = build()
		executor.start()

		/* El temporizador despierta con retraso (carga del sistema): 10:01:00.700 en lugar de 10:01:00.050 */
		await clock.fire(at(10, 1, 0, 700))
		assert.equal(clock.state.delay, 60_000 - 700 + 50)

		await clock.fire(at(10, 2, 0, 750))
		assert.equal(clock.state.delay, 60_000 - 750 + 50)
	})

	test('el margen de milisegundos no afecta lo que se evalúa: se usa el minuto, sin segundos ni ms', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const { executor, runs } = build()
		executor.start()
		await clock.fire(at(10, 1, 0, 50))
		assert.equal(runs.length, 1)
	})

	test('un despertar adelantado (:59.999) no repite un minuto ya evaluado y reprograma de inmediato', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const { executor, runs } = build()
		executor.start()

		await clock.fire(at(10, 1, 0, 50))
		assert.equal(runs.length, 1)

		await clock.fire(at(10, 1, 59, 999))
		assert.equal(runs.length, 1, 'el minuto 10:01 ya se evaluó')
		assert.equal(clock.state.delay, 1 + 50)

		await clock.fire(at(10, 2, 0, 50))
		assert.equal(runs.length, 2)
	})

	test('dos disparos dentro del mismo minuto evalúan ese minuto una sola vez', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const { executor, runs } = build()
		executor.start()
		await clock.fire(at(10, 1, 0, 50))
		await clock.fire(at(10, 1, 0, 900))
		await clock.fire(at(10, 1, 30, 0))
		assert.equal(runs.length, 1)
	})

	test('si el reloj del sistema se atrasa, los minutos ya evaluados se ignoran', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const { executor, runs } = build()
		executor.start()
		await clock.fire(at(10, 7, 0, 50))
		await clock.fire(at(10, 5, 0, 50))
		assert.equal(runs.length, 1)
		await clock.fire(at(10, 8, 0, 50))
		assert.equal(runs.length, 2)
	})

	test('el reloj puede saltar hacia adelante: se evalúa el minuto actual sin recuperar los perdidos', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const { executor, runs } = build()
		executor.start()
		await clock.fire(at(10, 1, 0, 50))
		await clock.fire(at(10, 30, 0, 50))
		assert.equal(runs.length, 2)
	})
})

describe('start y stop', () => {
	test('start crea un único temporizador aunque se llame varias veces', () => {
		const clock = manualClock(at(10, 0, 0, 0))
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		assert.equal(executor.status, PTaskExecutorStatuses.STOPPED)
		assert.equal(executor.start(), true)
		assert.equal(executor.start(), false)
		assert.equal(clock.state.created, 1)
		assert.equal(clock.state.active, 1)
		assert.equal(executor.status, PTaskExecutorStatuses.RUNNING)
	})

	test('stop cancela el temporizador y es seguro llamarlo varias veces', () => {
		const clock = manualClock(at(10, 0, 0, 0))
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		executor.start()
		assert.equal(executor.stop(), true)
		assert.equal(executor.stop(), false)
		assert.equal(clock.state.active, 0)
		assert.equal(executor.status, PTaskExecutorStatuses.STOPPED)
	})

	test('stop sin haber iniciado no hace nada', () => {
		const clock = manualClock(at(10, 0, 0, 0))
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		assert.equal(executor.stop(), false)
		assert.equal(clock.state.active, 0)
	})

	test('se puede reiniciar después de detenerlo', () => {
		const clock = manualClock(at(10, 0, 0, 0))
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		executor.start()
		executor.stop()
		assert.equal(executor.start(), true)
		assert.equal(clock.state.active, 1)
		assert.equal(executor.status, PTaskExecutorStatuses.RUNNING)
	})
})

describe('registro (logger)', () => {
	test('el inicio y la detención se registran como "system"', () => {
		manualClock(at(10, 0, 0, 0))
		const log = makeLogger()
		const executor = new PTaskExecutor({ logger: log.logger })
		executor.start()
		executor.stop()
		assert.equal(log.find('system', 'iniciado').length, 1)
		assert.equal(log.find('system', 'detenido').length, 1)
	})

	test('la revisión periódica se registra como "debug", no como "info"', async () => {
		const clock = manualClock(at(10, 0, 30, 0))
		const log = makeLogger()
		const executor = new PTaskExecutor({ logger: log.logger })
		executor.start()
		await clock.fire(at(10, 1, 0, 50))
		assert.equal(log.find('debug', 'Revisando tareas').length, 1)
		assert.equal(log.find('info', 'Revisando tareas').length, 0)
	})

	test('el objeto log se crea una sola vez y respeta un logger asignado después', () => {
		const executor = new PTaskExecutor()
		assert.equal(executor.log, executor.log)
		executor.log.info({ label: 'X', description: 'sin logger no falla' })

		const log = makeLogger()
		executor.logger = log.logger
		executor.log.warning({ label: 'X', description: 'ahora sí' })
		assert.equal(log.find('warning', 'ahora sí').length, 1)
	})
})
