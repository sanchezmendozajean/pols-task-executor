import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { PTaskExecutor, PTaskStatuses, PTypeOfExecution, PTaskDeclaration, PTodo, PTodoContext } from '../../src/index'
import { fnTask, makeLogger, runClock, waitFor } from './helpers'

type PAfter = Parameters<NonNullable<PTaskExecutor['onAfterExecute']>>[0]

const build = (todo: PTodo) => {
	const log = makeLogger()
	const executor = new PTaskExecutor({ logger: log.logger, tasks: [{ id: 't', schedule: { every: 1 }, todo }] })
	const after: PAfter[] = []
	executor.onAfterExecute = (params) => { after.push(params) }
	return { executor, log, after, task: executor.tasks.t }
}

/** Puerta que la prueba abre cuando quiere que una función en espera termine */
const gate = () => {
	let open!: () => void
	const opened = new Promise<void>(resolve => { open = resolve })
	return { opened, open }
}

/** Función que atiende el signal: se queda esperando y, al abortarse, rechaza con la razón del aborto */
const cooperative = (onStart?: () => void): PTodo => ({ signal }) => new Promise<void>((_, reject) => {
	onStart?.()
	signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})

describe('declaración de tareas con todo', () => {
	test('el ejemplo de uso: una función que se ejecuta cada 10 minutos', async () => {
		const calls: number[] = []
		const executor = new PTaskExecutor({
			logger: makeLogger().logger,
			tasks: [{ id: 'a', schedule: { every: 10 }, todo: () => { calls.push(1) } }]
		})
		const runs = await runClock(executor, new Date(2030, 2, 4, 0, 0), 25)
		assert.deepEqual(runs.a, [0, 10, 20])
		assert.equal(calls.length, 3)
	})

	test('la función recibe el contexto y se ejecuta con el ejecutor como "this"', async () => {
		let received: PTodoContext | undefined
		let self: unknown
		const { executor, after, task } = build(function (context) { received = context; self = this })
		executor.runTask('t')
		await waitFor(() => after.length == 1)

		assert.equal(self, executor)
		assert.equal(received!.executor, executor)
		assert.equal(received!.task, task)
		assert.equal(received!.type, PTypeOfExecution.MANUAL)
		assert.equal(received!.signal.aborted, false)
	})

	test('una función flecha accede al ejecutor desde el contexto', async () => {
		let ids: string[] = []
		const { executor, after } = build(({ executor }) => { ids = Object.keys(executor.tasks) })
		executor.runTask('t')
		await waitFor(() => after.length == 1)
		assert.deepEqual(ids, ['t'])
	})

	test('el contexto indica si la ejecución es automática', async () => {
		const types: PTypeOfExecution[] = []
		const executor = new PTaskExecutor({ logger: makeLogger().logger, tasks: [{ id: 'a', schedule: { every: 1 }, todo: ({ type }) => { types.push(type) } }] })
		await runClock(executor, new Date(2030, 2, 4, 0, 0), 2)
		assert.deepEqual(types, [PTypeOfExecution.AUTOMATIC, PTypeOfExecution.AUTOMATIC])
	})

	test('el valor que devuelve la función se ignora, sea o no una promesa', async () => {
		for (const todo of [() => 5, async () => 'texto', () => Promise.resolve({ a: 1 })] as PTodo[]) {
			const { executor, after } = build(todo)
			executor.runTask('t')
			await waitFor(() => after.length == 1)
			assert.equal(after[0].error, false)
		}
	})

	test('una tarea de tipo función no tiene proceso', async () => {
		const { executor, after, task } = build(() => { })
		executor.runTask('t')
		assert.equal(task.process, null)
		await waitFor(() => after.length == 1)
	})
})

describe('validación de la declaración al registrar', () => {
	const tryToSet = (declaration: unknown) => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		let error: Error | undefined
		try {
			executor.set({ id: 'tarea', ...(declaration as object) } as PTaskDeclaration)
		} catch (e) {
			error = e as Error
		}
		return { executor, error }
	}

	test('una tarea válida de cada tipo se registra', () => {
		assert.equal(tryToSet({ todo: () => { } }).error, undefined)
		assert.equal(tryToSet({ command: 'node -v' }).error, undefined)
		assert.equal(tryToSet({ command: 'node -v', workPath: '.', shell: true }).error, undefined)
	})

	test('command y todo a la vez se rechaza', () => {
		assert.match(tryToSet({ command: 'node -v', todo: () => { } }).error!.message, /"command" y "todo" a la vez/)
	})

	test('sin command ni todo se rechaza', () => {
		assert.match(tryToSet({ schedule: { every: 1 } }).error!.message, /debe tener "command" \(comando\) o "todo" \(función\)/)
		assert.ok(tryToSet({ command: 5 }).error)
		assert.ok(tryToSet({ command: null }).error)
	})

	test('una función en command se rechaza indicando que use todo', () => {
		assert.match(tryToSet({ command: () => { } }).error!.message, /Desde la versión 2 las funciones se declaran con "todo"/)
	})

	test('todo debe ser una función', () => {
		assert.match(tryToSet({ todo: 'node -v' }).error!.message, /"todo" de la tarea tarea debe ser una función/)
		assert.ok(tryToSet({ todo: {} }).error)
	})

	test('workPath y shell solo aplican a comandos', () => {
		assert.match(tryToSet({ todo: () => { }, workPath: '.' }).error!.message, /"workPath" y "shell" solo aplican/)
		assert.match(tryToSet({ todo: () => { }, shell: true }).error!.message, /"workPath" y "shell" solo aplican/)
		assert.match(tryToSet({ todo: () => { }, shell: false }).error!.message, /"workPath" y "shell" solo aplican/)
	})

	test('el mensaje identifica la tarea', () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		assert.throws(() => executor.set({ id: 'reporte-diario' } as never), /reporte-diario/)
	})

	test('set() es atómico también con errores de este tipo', () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		assert.throws(() => executor.set(fnTask('buena', { every: 1 }), { id: 'mala', command: () => { } } as never))
		assert.deepEqual(Object.keys(executor.tasks), [])
	})

	test('cambiar una tarea existente de comando a función (y al revés) es válido', () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		executor.set({ id: 'x', command: 'node -v', workPath: 'a' })
		const todo = () => { }
		executor.set({ id: 'x', todo })
		assert.equal(executor.tasks.x.command, todo)
		assert.equal(executor.tasks.x.workPath, undefined)
		executor.set({ id: 'x', command: 'node -v' })
		assert.equal(executor.tasks.x.command, 'node -v')
	})

	/* Comprobaciones de tipos: si alguna línea dejara de dar error, @ts-expect-error haría fallar la compilación */
	test('los tipos impiden las combinaciones inválidas', () => {
		const typeChecks = () => {
			// @ts-expect-error: no se puede indicar command y todo a la vez
			const a: PTaskDeclaration = { command: 'node -v', todo: () => { } }
			// @ts-expect-error: workPath solo aplica a comandos
			const b: PTaskDeclaration = { todo: () => { }, workPath: 'x' }
			// @ts-expect-error: shell solo aplica a comandos
			const c: PTaskDeclaration = { todo: () => { }, shell: true }
			// @ts-expect-error: command ya no acepta funciones
			const d: PTaskDeclaration = { command: () => { } }
			// @ts-expect-error: falta command o todo
			const e: PTaskDeclaration = { schedule: { every: 1 } }
			// @ts-expect-error: todo debe ser una función
			const f: PTaskDeclaration = { todo: 'node -v' }
			return [a, b, c, d, e, f]
		}
		assert.equal(typeof typeChecks, 'function')
	})
})

describe('detención de tareas de tipo función (cancelación cooperativa)', () => {
	test('una función que atiende el signal se detiene: stopTask resuelve true y se registra como detención', async () => {
		let started = false
		const { executor, log, after, task } = build(cooperative(() => { started = true }))
		executor.runTask('t')
		await waitFor(() => started)

		assert.ok(task.abortController, 'mientras corre hay un AbortController')
		assert.equal(await executor.stopTask('t'), true)

		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.equal(task.abortController, null)
		assert.equal(task.stopping, null)
		assert.equal(after.length, 1)
		assert.deepEqual({ code: after[0].code, error: after[0].error, killed: after[0].killed }, { code: 1, error: true, killed: true })
		assert.equal(log.find('info', 'detenida').length, 1)
		assert.equal(log.find('error', 'finalizada con error').length, 0, 'una detención no es un fallo')
	})

	test('una función que atiende el signal y termina normalmente: killed true, sin error', async () => {
		let started = false
		const { executor, after } = build(async ({ signal }) => {
			started = true
			await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
		})
		executor.runTask('t')
		await waitFor(() => started)
		assert.equal(await executor.stopTask('t'), true)
		assert.deepEqual({ error: after[0].error, killed: after[0].killed }, { error: false, killed: true })
	})

	test('una función que lanza un error propio al detenerse sí se registra como fallo', async () => {
		let started = false
		const { executor, log, after } = build(({ signal }) => new Promise<void>((_, reject) => {
			started = true
			signal.addEventListener('abort', () => reject(new Error('falla real')), { once: true })
		}))
		executor.runTask('t')
		await waitFor(() => started)
		assert.equal(await executor.stopTask('t'), true)
		assert.equal(log.find('error', 'finalizada con error').length, 1)
		assert.equal(after[0].killed, true)
	})

	test('una función que ignora el signal: stopTask devuelve false y la tarea sigue en RUNNING (nunca hay dos ejecuciones)', async () => {
		const door = gate()
		let started = 0
		const { executor, log, after, task } = build(async () => { started++; await door.opened })
		executor.runTask('t')
		await waitFor(() => started == 1)
		const signal = task.abortController!.signal

		assert.equal(await executor.stopTask('t', { gracePeriod: 100 }), false)
		assert.equal(signal.aborted, true, 'se pidió la detención')
		assert.equal(task.status, PTaskStatuses.RUNNING, 'la función sigue ejecutándose')
		assert.equal(task.stopping, null, 'ya no hay una detención pendiente')
		assert.equal(log.find('warning', 'no atiende el "signal"').length, 1)
		assert.equal(executor.runTask('t'), false, 'no se permite una segunda ejecución')
		assert.equal(after.length, 0)

		door.open()
		await waitFor(() => after.length == 1)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.deepEqual({ error: after[0].error, killed: after[0].killed }, { error: false, killed: true })
		assert.equal(started, 1)
		assert.equal(await executor.stopTask('t'), false, 'ya no está en ejecución')
	})

	test('se puede volver a pedir la detención y esa segunda llamada resuelve true cuando la función termina', async () => {
		const door = gate()
		let started = false
		const { executor, after } = build(async () => { started = true; await door.opened })
		executor.runTask('t')
		await waitFor(() => started)

		assert.equal(await executor.stopTask('t', { gracePeriod: 50 }), false)
		const second = executor.stopTask('t', { gracePeriod: 5000 })
		door.open()
		assert.equal(await second, true)
		assert.equal(after.length, 1)
	})

	test('llamadas simultáneas comparten el resultado y se ejecuta una sola vez el cierre', async () => {
		let started = false
		const { executor, after } = build(cooperative(() => { started = true }))
		executor.runTask('t')
		await waitFor(() => started)
		const results = await Promise.all([executor.stopTask('t'), executor.stopTask('t'), executor.stopTask('t')])
		assert.deepEqual(results, [true, true, true])
		assert.equal(after.length, 1)
	})

	test('stopTask con una función que no está en ejecución devuelve false', async () => {
		const { executor } = build(() => { })
		assert.equal(await executor.stopTask('t'), false)
	})

	test('si se pide detener antes de que la función arranque, no llega a ejecutarse', async () => {
		let executed = false
		const { executor, after } = build(() => { executed = true })
		executor.runTask('t')
		assert.equal(await executor.stopTask('t'), true)
		assert.equal(executed, false)
		assert.deepEqual({ error: after[0].error, killed: after[0].killed }, { error: true, killed: true })
	})

	test('cada ejecución recibe un signal nuevo: abortar una no afecta a la siguiente', async () => {
		const signals: AbortSignal[] = []
		let started = 0
		const { executor, after } = build(({ signal }) => new Promise<void>((resolve, reject) => {
			signals.push(signal)
			started++
			if (started == 2) return setTimeout(resolve, 20)
			signal.addEventListener('abort', () => reject(signal.reason), { once: true })
		}))

		executor.runTask('t')
		await waitFor(() => started == 1)
		await executor.stopTask('t')
		assert.equal(signals[0].aborted, true)

		executor.runTask('t')
		await waitFor(() => after.length == 2)
		assert.notEqual(signals[0], signals[1])
		assert.equal(signals[1].aborted, false)
		assert.deepEqual(after.map(a => a.killed), [true, false])
	})

	test('removeTask aborta el signal de una función en ejecución y la tarea no se vuelve a programar', async () => {
		let started = false
		const { executor, after } = build(cooperative(() => { started = true }))
		executor.runTask('t')
		await waitFor(() => started)

		assert.equal(executor.removeTask('t'), true)
		assert.equal(executor.tasks.t, undefined)
		await waitFor(() => after.length == 1)
		assert.equal(after[0].killed, true)

		const runs = await runClock(executor, new Date(2030, 2, 4, 0, 0), 3)
		assert.equal(runs.t, undefined)
	})

	test('removeTask de una función que ignora el signal: sigue hasta terminar por su cuenta', async () => {
		const door = gate()
		let started = false
		const { executor, after } = build(async () => { started = true; await door.opened })
		executor.runTask('t')
		await waitFor(() => started)

		assert.equal(executor.removeTask('t'), true)
		assert.equal(after.length, 0)
		door.open()
		await waitFor(() => after.length == 1)
		assert.equal(after[0].killed, true)
	})

	test('toJSON no expone el AbortController', async () => {
		let started = false
		const { executor, task } = build(cooperative(() => { started = true }))
		executor.runTask('t')
		await waitFor(() => started)
		assert.ok(task.abortController)
		assert.equal('abortController' in JSON.parse(JSON.stringify(task)), false)
		await executor.stopTask('t')
	})
})
