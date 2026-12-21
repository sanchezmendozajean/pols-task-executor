import { afterEach, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { PTaskExecutor, PTaskStatuses, PStdType } from '../../src/index'
import { childCommand, isAlive, makeLogger, waitFor } from './helpers'

type PAfter = Parameters<NonNullable<PTaskExecutor['onAfterExecute']>>[0]

const executors: PTaskExecutor[] = []
/** Pids de todos los nietos lanzados durante las pruebas, para poder eliminarlos si una prueba falla */
const grandchildren = new Set<number>()

/** Ejecutor con una tarea de tipo comando que registra su salida, los eventos y el pid del proceso nieto */
const build = (mode: string) => {
	const log = makeLogger()
	const executor = new PTaskExecutor({ logger: log.logger, tasks: [{ id: 't', schedule: { every: 1 }, command: childCommand(mode) }] })
	executors.push(executor)

	const after: PAfter[] = []
	const out: string[] = []
	executor.onAfterExecute = (params) => { after.push(params) }
	executor.onStd = ({ type, data }) => {
		if (type != PStdType.OUT) return
		out.push(data)
		const pid = Number(/^GRANDCHILD (\d+)$/.exec(data)?.[1])
		if (pid) grandchildren.add(pid)
	}

	const grandchild = () => Number(out.find(line => line.startsWith('GRANDCHILD '))?.split(' ')[1])

	/** Lanza la tarea y espera a que el proceso y su nieto estén vivos */
	const start = async () => {
		assert.equal(executor.runTask('t'), true)
		await waitFor(() => !!grandchild() && (mode != 'stubborn' || out.includes('READY')), 15000, 'el proceso nieto')
		assert.ok(isAlive(executor.tasks.t.process!.pid!), 'el proceso principal está vivo')
		assert.ok(isAlive(grandchild()), 'el proceso nieto está vivo')
	}

	return { executor, log, after, out, grandchild, start, task: executor.tasks.t }
}

/* Aunque una prueba falle, no deben quedar procesos de larga duración abiertos */
afterEach(async () => {
	for (const executor of executors.splice(0)) {
		for (const id of Object.keys(executor.tasks)) await executor.stopTask(id, { gracePeriod: 500 }).catch(() => { })
	}
	/* Los nietos van "detached": si una prueba falló y no se mataron, se eliminan aquí para no dejar procesos abiertos */
	for (const pid of grandchildren) {
		if (isAlive(pid)) {
			try { process.kill(pid, 'SIGKILL') } catch { /* ya terminó */ }
		}
	}
	grandchildren.clear()
})

describe('stopTask', () => {
	test('con una tarea que no está en ejecución devuelve false', async () => {
		const { executor } = build('tree')
		assert.equal(await executor.stopTask('t'), false)
	})

	test('termina el proceso y también a sus descendientes', async () => {
		const { executor, after, grandchild, start, task } = build('tree')
		await start()
		const pid = task.process!.pid!
		const nieto = grandchild()

		assert.equal(await executor.stopTask('t'), true)
		await waitFor(() => !isAlive(pid) && !isAlive(nieto), 5000, 'que mueran el proceso y su nieto')
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.equal(task.stopping, null)
		assert.equal(after.length, 1)
		assert.equal(after[0].killed, true)
		assert.equal(after[0].error, true)
	})

	test('onAfterExecute indica killed: false cuando el proceso termina por su cuenta', async () => {
		const { executor, after } = build('exit 0')
		executor.runTask('t')
		await waitFor(() => after.length == 1, 15000)
		assert.equal(after[0].killed, false)
	})

	test('dos llamadas simultáneas comparten el resultado y el proceso se cierra una sola vez', async () => {
		const { executor, after, start } = build('tree')
		await start()
		const results = await Promise.all([executor.stopTask('t'), executor.stopTask('t'), executor.stopTask('t')])
		assert.deepEqual(results, [true, true, true])
		assert.equal(after.length, 1)
	})

	test('una vez detenida, la tarea se puede volver a ejecutar y detener', async () => {
		const { executor, after, out, grandchild, start, task } = build('tree')
		await start()
		assert.equal(await executor.stopTask('t'), true)

		out.length = 0
		await start()
		const pid = task.process!.pid!
		const nieto = grandchild()
		assert.equal(await executor.stopTask('t'), true)
		await waitFor(() => !isAlive(pid) && !isAlive(nieto), 5000)
		assert.equal(after.length, 2)
	})

	test('un proceso que ignora SIGTERM se cierra igualmente (en Linux/macOS, tras escalar a SIGKILL)', async () => {
		const { executor, log, after, grandchild, start, task } = build('stubborn')
		await start()
		const pid = task.process!.pid!
		const nieto = grandchild()

		const startedAt = Date.now()
		assert.equal(await executor.stopTask('t', { gracePeriod: 400 }), true)
		await waitFor(() => !isAlive(pid) && !isAlive(nieto), 5000)
		assert.equal(after[0].killed, true)

		if (process.platform != 'win32') {
			assert.ok(Date.now() - startedAt >= 400, 'espera el periodo de gracia antes de forzar')
			assert.equal(log.find('warning', 'se fuerza su cierre').length, 1)
		}
	})

	test('un proceso que termina antes de agotar el periodo de gracia no se fuerza', async () => {
		const { executor, log, start } = build('tree')
		await start()
		assert.equal(await executor.stopTask('t', { gracePeriod: 5000 }), true)
		assert.equal(log.find('warning', 'se fuerza su cierre').length, 0)
		assert.equal(log.find('error', 'no pudo ser detenida').length, 0)
	})
})

describe('removeTask con un comando en ejecución', () => {
	test('detiene el proceso y a sus descendientes y elimina la tarea', async () => {
		const { executor, after, grandchild, start, task } = build('tree')
		await start()
		const pid = task.process!.pid!
		const nieto = grandchild()

		assert.equal(executor.removeTask('t'), true)
		assert.equal(executor.tasks.t, undefined)
		await waitFor(() => !isAlive(pid) && !isAlive(nieto), 5000, 'que mueran el proceso y su nieto')
		await waitFor(() => after.length == 1, 5000)
		assert.equal(after[0].killed, true)
	})
})
