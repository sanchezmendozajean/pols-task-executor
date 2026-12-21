import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import { PTaskExecutor, PTaskStatuses, PStdType, PTypeOfExecution } from '../../src/index'
import { childCommand, makeLogger, waitFor } from './helpers'

type PAfter = Parameters<NonNullable<PTaskExecutor['onAfterExecute']>>[0]

/** Ejecutor con una tarea de tipo comando, un registro de su salida y de sus eventos */
const build = (command: string, extra?: { shell?: boolean, workPath?: string }) => {
	const log = makeLogger()
	const executor = new PTaskExecutor({ logger: log.logger, tasks: [{ id: 't', schedule: { every: 1 }, command, ...extra }] })
	const after: PAfter[] = []
	const std: { type: PStdType, data: string }[] = []
	executor.onAfterExecute = (params) => { after.push(params) }
	executor.onStd = ({ type, data }) => { std.push({ type, data }) }

	const out = () => std.filter(s => s.type == PStdType.OUT).map(s => s.data)
	const err = () => std.filter(s => s.type == PStdType.ERROR).map(s => s.data)
	const run = async () => {
		executor.runTask('t')
		await waitFor(() => after.length == 1, 15000, 'fin de la tarea')
	}
	return { executor, log, after, std, out, err, run, task: executor.tasks.t }
}

describe('tareas de tipo comando', () => {
	test('un comando que termina bien: código 0, sin error, tarea en REPOSE con duración', async () => {
		const { run, after, task, log } = build(childCommand('exit', 0))
		await run()
		assert.deepEqual(
			{ code: after[0].code, error: after[0].error, killed: after[0].killed, type: after[0].type },
			{ code: 0, error: false, killed: false, type: PTypeOfExecution.MANUAL }
		)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.ok(task.duration! > 0)
		assert.equal(log.find('info', 'Exitcode 0').length, 1)
	})

	test('un comando que termina con código distinto de 0 se reporta como error', async () => {
		const { run, after } = build(childCommand('exit', 3))
		await run()
		assert.deepEqual({ code: after[0].code, error: after[0].error }, { code: 3, error: true })
	})

	test('la tarea se puede ejecutar de nuevo después de terminar', async () => {
		const { executor, after, run, task } = build(childCommand('exit', 0))
		await run()
		assert.equal(executor.runTask('t'), true)
		assert.equal(task.status, PTaskStatuses.RUNNING)
		await waitFor(() => after.length == 2, 15000)
	})

	test('la salida llega por líneas completas, separando stdout de stderr', async () => {
		const { run, out, err } = build(childCommand('lines'))
		await run()
		/* Una línea partida entre dos escrituras llega completa; las líneas vacías se omiten; se conserva la sangría */
		assert.deepEqual(out(), ['uno', 'dos', 'tres', '   con sangría', 'sin salto final'])
		assert.deepEqual(err(), ['err1', 'err2'])
	})

	test('un carácter multibyte partido entre dos escrituras no se corrompe', async () => {
		const { run, out } = build(childCommand('utf8'))
		await run()
		assert.deepEqual(out(), ['ñandú ✓ áéí'])
	})

	test('las variables $VAR se expanden con el entorno', async () => {
		process.env.PTASK_TEST_VAR = 'valor expandido'
		try {
			const { run, out } = build(childCommand('echo', '"$PTASK_TEST_VAR"', 'fin'))
			await run()
			assert.deepEqual(out(), ['valor expandido|fin'])
		} finally {
			delete process.env.PTASK_TEST_VAR
		}
	})

	test('las comillas agrupan argumentos con espacios', async () => {
		const { run, out } = build(childCommand('echo', '"dos palabras"', "'otra más'"))
		await run()
		assert.deepEqual(out(), ['dos palabras|otra más'])
	})

	test('workPath define el directorio de trabajo', async () => {
		const dir = fs.realpathSync.native(os.tmpdir())
		const { run, out } = build(childCommand('cwd'), { workPath: dir })
		await run()
		assert.equal(fs.realpathSync.native(out()[0].replace('CWD ', '')), dir)
	})

	test('onBeforeExecute se dispara antes de lanzar el proceso', async () => {
		const { executor, out } = build(childCommand('echo', 'x'))
		const order: string[] = []
		executor.onBeforeExecute = () => { order.push(`before(salida=${out().length})`) }
		executor.onAfterExecute = () => { order.push(`after(salida=${out().length})`) }
		executor.runTask('t')
		await waitFor(() => order.length == 2, 15000)
		assert.deepEqual(order, ['before(salida=0)', 'after(salida=1)'])
	})
})

describe('comandos no soportados y errores al lanzar el proceso', () => {
	for (const [name, command, expected] of [
		['operador &&', 'node -e "1" && node -e "2"', /no soportados \(&&\)/],
		['pipe', 'node -e "1" | node -e "2"', /no soportados \(\|\)/],
		['redirección', 'node -e "1" > salida.txt', /no soportados \(>\)/],
		['punto y coma', 'node -e "1" ; node -e "2"', /no soportados \(;\)/],
		['glob', 'node *.js', /no soportados \(\*\.js\)/],
		['comando vacío', '   ', /vacío/],
	] as const) {
		test(`${name}: no se ejecuta, se informa con un error claro y la tarea no queda bloqueada`, async () => {
			const { executor, after, log, task } = build(command)
			executor.runTask('t')
			assert.equal(after.length, 1, 'onAfterExecute se dispara una sola vez, de inmediato')
			assert.equal(after[0].error, true)
			assert.equal(task.status, PTaskStatuses.REPOSE)
			assert.match(String(log.entries.find(e => e.level == 'error')?.body), expected)
			assert.equal(executor.runTask('t'), true)
		})
	}

	test('un ejecutable inexistente termina con error y onAfterExecute se dispara exactamente una vez', async () => {
		const { executor, after, err, task } = build('ejecutable-que-no-existe-xyz --opcion')
		executor.runTask('t')
		await waitFor(() => after.length >= 1, 15000)
		await new Promise(resolve => setTimeout(resolve, 300))
		assert.equal(after.length, 1)
		assert.equal(after[0].error, true)
		assert.equal(task.status, PTaskStatuses.REPOSE)
		assert.match(err().join('\n'), /ENOENT/)
	})
})

describe('opción shell: true', () => {
	test('permite operadores de shell como &&', async () => {
		const command = `${childCommand('echo', 'uno')} && ${childCommand('echo', 'dos')}`
		const { run, out, after } = build(command, { shell: true })
		await run()
		assert.deepEqual(out(), ['uno', 'dos'])
		assert.equal(after[0].error, false)
	})

	test('permite pipes', async () => {
		const { run, out } = build(`${childCommand('echo', 'texto')} | ${childCommand('echo', 'ignorado')}`, { shell: true })
		await run()
		assert.ok(out().includes('ignorado'))
	})

	test('el código de salida del comando se propaga', async () => {
		const { run, after } = build(childCommand('exit', 5), { shell: true })
		await run()
		assert.deepEqual({ code: after[0].code, error: after[0].error }, { code: 5, error: true })
	})
})

describe('errores en los manejadores de eventos', () => {
	test('si onStd lanza un error, se registra y la tarea termina con normalidad', async () => {
		const { executor, run, log, after, task } = build(childCommand('lines'))
		executor.onStd = () => { throw new Error('falla en onStd') }
		await run()
		assert.ok(log.find('error', 'onStd').length >= 1)
		assert.equal(after[0].error, false)
		assert.equal(task.status, PTaskStatuses.REPOSE)
	})

	test('si onAfterExecute lanza un error, se registra y la tarea queda en REPOSE', async () => {
		const { executor, log, task } = build(childCommand('exit', 0))
		executor.onAfterExecute = () => { throw new Error('falla en onAfterExecute') }
		executor.runTask('t')
		await waitFor(() => log.find('error', 'onAfterExecute').length == 1, 15000)
		assert.equal(task.status, PTaskStatuses.REPOSE)
	})
})
