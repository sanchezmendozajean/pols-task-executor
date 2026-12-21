import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { PTaskExecutor, PTaskStatuses, PTypeOfExecution, PTaskDeclaration } from '../../src/index'
import { fnTask, makeLogger, runClock, sleep, waitFor } from './helpers'

type PAfter = Parameters<NonNullable<PTaskExecutor['onAfterExecute']>>[0]

/** Ejecutor con una tarea de tipo función y un registro de lo que ocurre con ella */
const build = (command: PTaskDeclaration['command'], extra?: Partial<PTaskDeclaration>) => {
	const log = makeLogger()
	const executor = new PTaskExecutor({ logger: log.logger, tasks: [{ id: 't', schedule: { every: 1 }, command, ...extra }] })
	const after: PAfter[] = []
	const before: { type: PTypeOfExecution }[] = []
	executor.onAfterExecute = (params) => { after.push(params) }
	executor.onBeforeExecute = (params) => { before.push({ type: params.type }) }
	return { executor, log, after, before, task: executor.tasks.t }
}

describe('tareas de tipo función: ciclo de vida', () => {
	test('una función asíncrona termina, queda en REPOSE y dispara onAfterExecute', async () => {
		const { executor, after, task } = build(async () => { await sleep(20) })
		assert.equal(executor.runTask('t'), true)
		assert.equal(task.status, PTaskStatuses.RUNNING)
		await waitFor(() => after.length == 1)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.deepEqual(
			{ code: after[0].code, error: after[0].error, killed: after[0].killed, type: after[0].type },
			{ code: 0, error: false, killed: false, type: PTypeOfExecution.MANUAL }
		)
	})

	test('una función síncrona (que no devuelve una promesa) también funciona', async () => {
		const { executor, after, task } = build(() => { })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.equal(after[0].error, false)
	})

	test('una función que lanza un error síncrono termina con error y no bloquea la tarea', async () => {
		const { executor, log, after, task } = build(() => { throw new Error('boom') })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.deepEqual({ code: after[0].code, error: after[0].error }, { code: 1, error: true })
		assert.equal(log.find('error', 'finalizada con error').length, 1)
	})

	test('una función que rechaza su promesa termina con error', async () => {
		const { executor, after } = build(async () => { throw new Error('rechazada') })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		assert.equal(after[0].error, true)
	})

	test('después de terminar (con éxito o con error) la tarea se puede volver a ejecutar', async () => {
		let calls = 0
		const { executor, after } = build(async () => { if (++calls == 2) throw new Error('segunda falla') })
		for (let i = 1; i <= 3; i++) {
			assert.equal(executor.runTask('t'), true, `ejecución ${i}`)
			await waitFor(() => after.length == i)
		}
		assert.equal(calls, 3)
		assert.deepEqual(after.map(a => a.error), [false, true, false])
	})

	test('runTask devuelve false mientras la tarea sigue en ejecución', async () => {
		let release: (() => void) | undefined
		const { executor, after } = build(() => new Promise<void>(resolve => { release = resolve }))
		assert.equal(executor.runTask('t'), true)
		assert.equal(executor.runTask('t'), false)
		await waitFor(() => !!release, 2000, 'que la función arranque')
		release!()
		release = undefined
		await waitFor(() => after.length == 1)

		assert.equal(executor.runTask('t'), true)
		await waitFor(() => !!release, 2000, 'que la segunda ejecución arranque')
		release!()
		await waitFor(() => after.length == 2)
	})

	test('la función se ejecuta con el ejecutor como "this"', async () => {
		let self: unknown
		const { executor, after } = build(function (this: unknown) { self = this })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		assert.equal(self, executor)
	})

	test('se calculan runningStart, runningEnd y duration (ms)', async () => {
		const { executor, after, task } = build(async () => { await sleep(120) })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		assert.ok(task.runningStart && task.runningEnd)
		assert.ok(task.duration! >= 100 && task.duration! < 2000, `duration=${task.duration}`)
		assert.equal(task.duration, task.runningEnd!.timestamp! - task.runningStart!.timestamp!)
	})

	test('stopTask no aplica a funciones: devuelve false y la función termina sola', async () => {
		let release: (() => void) | undefined
		const { executor, after } = build(() => new Promise<void>(resolve => { release = resolve }))
		executor.runTask('t')
		assert.equal(await executor.stopTask('t'), false)
		release!()
		await waitFor(() => after.length == 1)
	})
})

describe('eventos onBeforeExecute y onAfterExecute', () => {
	test('onBeforeExecute indica si la ejecución fue manual o automática', async () => {
		const { executor, before, after } = build(() => { })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		await runClock(executor, new Date(2030, 2, 4, 0, 0), 1)
		assert.deepEqual(before.map(b => b.type), [PTypeOfExecution.MANUAL, PTypeOfExecution.AUTOMATIC])
	})

	test('si onBeforeExecute lanza un error, la tarea no se ejecuta, termina con error y no queda bloqueada', async () => {
		let executed = false
		const { executor, log, after, task } = build(() => { executed = true })
		executor.onBeforeExecute = () => { throw new Error('no permitido') }
		executor.runTask('t')
		assert.equal(executed, false)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.equal(after.length, 1)
		assert.deepEqual({ code: after[0].code, error: after[0].error }, { code: 1, error: true })
		assert.equal(log.find('error', 'finalizada con error').length, 1)
		assert.equal(executor.runTask('t'), true)
	})

	test('si onAfterExecute lanza un error, se registra y no afecta a la tarea ni al proceso', async () => {
		const { executor, log, task } = build(() => { })
		executor.onAfterExecute = () => { throw new Error('falla en el manejador') }
		executor.runTask('t')
		await waitFor(() => log.find('error', 'onAfterExecute').length == 1)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.equal(executor.runTask('t'), true)
	})
})

describe('ejecución automática', () => {
	test('si la ejecución anterior sigue en curso se omite y se deja un aviso solo cuando le tocaba ejecutarse', async () => {
		let release: (() => void) | undefined
		let executions = 0
		const { executor, log, task } = build(() => new Promise<void>(resolve => { executions++; release = resolve }))
		executor.set({ id: 't', schedule: { minutes: [0, 1, 2] }, command: task.command })

		await runClock(executor, new Date(2030, 2, 4, 0, 0), 6)
		assert.equal(executions, 1, 'la tarea sigue en curso: solo hubo la primera ejecución')
		assert.equal(log.find('warning', 'omitida').length, 2, 'avisos en los minutos 1 y 2, no en el resto')
		release!()
	})

	test('un error al revisar una tarea se registra y no impide revisar las demás', async () => {
		const log = makeLogger()
		const executor = new PTaskExecutor({ logger: log.logger, tasks: [fnTask('rota', { every: 1 }), fnTask('sana', { every: 1 })] })
		const broken: { compiledSchedules: unknown } = executor.tasks.rota
		broken.compiledSchedules = null

		const runs = await runClock(executor, new Date(2030, 2, 4, 0, 0), 3)
		assert.deepEqual(runs.sana, [0, 1, 2])
		assert.equal(runs.rota, undefined)
		assert.equal(log.find('error', 'Error al revisar la tarea rota').length, 3)
	})
})

describe('administración de tareas', () => {
	test('set devuelve los ids; sin id se genera uno único', () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		const ids = executor.set(fnTask('a', undefined), { schedule: undefined, command: () => { } }, { schedule: undefined, command: () => { } })
		assert.equal(ids[0], 'a')
		assert.equal(new Set(ids).size, 3)
		assert.match(ids[1], /^[0-9a-f-]{36}$/)
		assert.deepEqual(Object.keys(executor.tasks).sort(), [...ids].sort())
	})

	test('set sobre un id existente actualiza la tarea sin perder su estado', () => {
		const { executor, task } = build(() => { })
		task.status = PTaskStatuses.RUNNING
		const replacement = () => { }
		executor.set({ id: 't', schedule: { every: 9 }, command: replacement, workPath: 'x', shell: true })
		assert.equal(executor.tasks.t, task, 'es el mismo objeto')
		assert.equal(task.status, PTaskStatuses.RUNNING)
		assert.equal(task.command, replacement)
		assert.deepEqual([task.workPath, task.shell], ['x', true])
		assert.equal((task.compiledSchedules[0] as { every: number }).every, 9)
	})

	test('runTask con un id inexistente lanza un error', () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		assert.throws(() => executor.runTask('nada'), /No existe tarea con id "nada"/)
	})

	test('stopTask con un id inexistente rechaza la promesa', async () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		await assert.rejects(executor.stopTask('nada'), /No existe tarea con id "nada"/)
	})

	test('removeTask elimina la tarea; con un id inexistente devuelve false', () => {
		const { executor } = build(() => { })
		assert.equal(executor.removeTask('t'), true)
		assert.equal(executor.tasks.t, undefined)
		assert.equal(executor.removeTask('t'), false)
	})

	test('removeTask de una función en ejecución avisa que no se puede interrumpir, y no se vuelve a programar', async () => {
		let release: (() => void) | undefined
		const { executor, log, after } = build(() => new Promise<void>(resolve => { release = resolve }))
		executor.runTask('t')
		assert.equal(executor.removeTask('t'), true)
		assert.equal(log.find('warning', 'no se puede interrumpir').length, 1)

		await waitFor(() => !!release, 2000, 'que la función arranque')
		release!()
		await waitFor(() => after.length == 1)
		const runs = await runClock(executor, new Date(2030, 2, 4, 0, 0), 3)
		assert.equal(runs.t, undefined)
	})
})
