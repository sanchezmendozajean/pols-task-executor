import { describe, test, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { PTaskExecutor, PTaskStatuses, PTodo } from '../../src/index'
import { makeLogger, flush, waitFor } from './helpers'

type PAfter = Parameters<NonNullable<PTaskExecutor['onAfterExecute']>>[0]

/** Puerta que la prueba abre cuando quiere que una función en espera termine */
const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(resolve => { open = resolve })
	return { opened, open }
}

const build = (todo: PTodo, expectedDuration?: number) => {
	const log = makeLogger()
	const executor = new PTaskExecutor({ logger: log.logger, tasks: [{ id: 't', todo, expectedDuration }] })
	const after: PAfter[] = []
	executor.onAfterExecute = (params) => { after.push(params) }
	return { executor, log, after, task: executor.tasks.t, slow: () => log.find('warning', 'en ejecución') }
}

const MINUTE = 60_000

afterEach(() => { mock.timers.reset() })

/** Avanza el reloj simulado minuto a minuto (un tick grande solo dispara el primer temporizador: el siguiente se arma con la hora ya avanzada) */
const advance = (minutes: number) => {
	for (let i = 0; i < minutes; i++) mock.timers.tick(MINUTE)
}

describe('aviso de ejecución prolongada (expectedDuration)', () => {
	test('avisa al superar la duración esperada y luego cada minuto', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const door = gate()
		const { executor, slow } = build(() => door.opened, 5)
		executor.runTask('t')
		await flush()

		mock.timers.tick(5 * MINUTE - 1)
		assert.equal(slow().length, 0, 'antes de cumplirse los 5 minutos no avisa')

		mock.timers.tick(1)
		assert.equal(slow().length, 1)
		assert.match(slow()[0].description!, /Tarea t lleva 5 minutos en ejecución \(duración esperada: 5\)/)

		mock.timers.tick(MINUTE)
		mock.timers.tick(MINUTE)
		assert.deepEqual(slow().map(e => e.description!.match(/lleva (\d+)/)![1]), ['5', '6', '7'])

		mock.timers.tick(MINUTE - 1)
		assert.equal(slow().length, 3, 'no avisa antes de completarse el siguiente minuto')
		door.open()
	})

	test('con duración esperada de 1 minuto el mensaje va en singular', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const door = gate()
		const { executor, slow } = build(() => door.opened, 1)
		executor.runTask('t')
		await flush()
		mock.timers.tick(MINUTE)
		assert.match(slow()[0].description!, /lleva 1 minuto en ejecución/)
		door.open()
	})

	test('solo informa: la tarea sigue en ejecución y no se aborta', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const door = gate()
		let signal: AbortSignal | undefined
		const { executor, after, task, slow } = build((context) => { signal = context.signal; return door.opened }, 2)
		executor.runTask('t')
		await flush()
		advance(10)

		assert.equal(slow().length, 9, 'avisos en los minutos 2 a 10')
		assert.equal(task.status, PTaskStatuses.RUNNING)
		assert.equal(signal!.aborted, false)
		assert.equal(after.length, 0)
		assert.equal(executor.runTask('t'), false, 'sigue sin poder iniciarse una segunda ejecución')

		door.open()
		await flush()
		assert.equal(after.length, 1)
		assert.equal(after[0].error, false)
	})

	test('al terminar la tarea dejan de emitirse avisos y no queda temporizador', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const door = gate()
		const { executor, after, task, slow } = build(() => door.opened, 3)
		executor.runTask('t')
		await flush()
		advance(4)
		assert.equal(slow().length, 2)
		assert.notEqual(task.slowTimer, null)

		door.open()
		await flush()
		assert.equal(after.length, 1)
		assert.equal(task.slowTimer, null)

		advance(10)
		assert.equal(slow().length, 2)
	})

	test('una tarea que termina a tiempo no avisa ni deja temporizador', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const { executor, after, task, slow } = build(() => { }, 5)
		executor.runTask('t')
		await flush()
		assert.equal(after.length, 1)
		assert.equal(task.slowTimer, null)
		advance(30)
		assert.equal(slow().length, 0)
	})

	test('una tarea que falla cancela los avisos', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const { executor, after, task, slow } = build(() => { throw new Error('boom') }, 1)
		executor.runTask('t')
		await flush()
		assert.equal(after.length, 1)
		assert.equal(after[0].error, true)
		assert.equal(task.slowTimer, null)
		mock.timers.tick(5 * MINUTE)
		assert.equal(slow().length, 0)
	})

	test('si onBeforeExecute lanza un error no queda temporizador', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const { executor, task, slow } = build(() => { }, 1)
		executor.onBeforeExecute = () => { throw new Error('boom') }
		executor.runTask('t')
		await flush()
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.equal(task.slowTimer, null)
		mock.timers.tick(5 * MINUTE)
		assert.equal(slow().length, 0)
	})

	test('detener la tarea con stopTask cancela los avisos', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const { executor, task, slow } = build(({ signal }) => new Promise<void>((_, reject) => {
			signal.addEventListener('abort', () => reject(signal.reason), { once: true })
		}), 2)
		executor.runTask('t')
		await flush()
		advance(3)
		assert.equal(slow().length, 2)

		assert.equal(await executor.stopTask('t'), true)
		assert.equal(task.slowTimer, null)
		advance(10)
		assert.equal(slow().length, 2)
	})

	test('cada ejecución cuenta desde su propio inicio', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		let door = gate()
		const { executor, after, slow } = build(() => door.opened, 2)

		executor.runTask('t')
		await flush()
		advance(3)
		assert.equal(slow().length, 2)
		door.open()
		await flush()
		assert.equal(after.length, 1)

		door = gate()
		executor.runTask('t')
		await flush()
		advance(1)
		mock.timers.tick(MINUTE - 1)
		assert.equal(slow().length, 2, 'la segunda ejecución aún no cumple su duración esperada')
		mock.timers.tick(1)
		assert.equal(slow().length, 3)
		assert.match(slow()[2].description!, /lleva 2 minutos/)
		door.open()
	})

	test('sin expectedDuration no hay avisos ni temporizador', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const door = gate()
		const { executor, task, slow } = build(() => door.opened)
		executor.runTask('t')
		await flush()
		assert.equal(task.slowTimer, null)
		advance(60)
		assert.equal(slow().length, 0)
		door.open()
	})

	test('también funciona con tareas de tipo comando', async () => {
		const log = makeLogger()
		const executor = new PTaskExecutor({ logger: log.logger, tasks: [{ id: 'c', command: 'node -v', expectedDuration: 1 }] })
		const after: PAfter[] = []
		executor.onAfterExecute = (params) => { after.push(params) }
		const task = executor.tasks.c

		executor.runTask('c')
		assert.notEqual(task.slowTimer, null, 'mientras el proceso corre hay un temporizador')
		await waitFor(() => after.length == 1)
		assert.equal(task.slowTimer, null)
	})

	test('un fallo al lanzar el comando también cancela los avisos', async () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger, tasks: [{ id: 'c', command: 'no-existe-xyz-123', expectedDuration: 1 }] })
		const after: PAfter[] = []
		executor.onAfterExecute = (params) => { after.push(params) }

		executor.runTask('c')
		await waitFor(() => after.length == 1)
		assert.equal(executor.tasks.c.slowTimer, null)
	})
})

describe('validación y datos de expectedDuration', () => {
	test('se acepta un entero positivo y queda en la tarea', () => {
		const executor = new PTaskExecutor({ tasks: [{ id: 'a', todo: () => { }, expectedDuration: 5 }] })
		assert.equal(executor.tasks.a.expectedDuration, 5)
	})

	test('valores no válidos lanzan un error y no registran ninguna tarea del lote', () => {
		for (const value of [0, -1, 1.5, NaN, Infinity, '5' as unknown as number]) {
			const executor = new PTaskExecutor
			assert.throws(
				() => executor.set({ id: 'ok', todo: () => { } }, { id: 'mala', todo: () => { }, expectedDuration: value }),
				/expectedDuration.*tarea mala.*entero|tarea mala.*expectedDuration.*entero/,
				String(value)
			)
			assert.deepEqual(Object.keys(executor.tasks), [], String(value))
		}
	})

	test('se puede quitar volviendo a registrar la tarea sin expectedDuration', () => {
		const executor = new PTaskExecutor({ tasks: [{ id: 'a', todo: () => { }, expectedDuration: 5 }] })
		executor.set({ id: 'a', todo: () => { } })
		assert.equal(executor.tasks.a.expectedDuration, undefined)
	})

	test('el temporizador no aparece al serializar la tarea', async () => {
		mock.timers.enable({ apis: ['setTimeout'] })
		const door = gate()
		const { executor, task } = build(() => door.opened, 5)
		executor.runTask('t')
		await flush()
		assert.notEqual(task.slowTimer, null)

		const json = JSON.parse(JSON.stringify(task))
		assert.equal('slowTimer' in json, false)
		assert.equal(json.expectedDuration, 5)
		door.open()
	})
})
