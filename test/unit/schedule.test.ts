import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { PTaskExecutor } from '../../src/index'
import { fnTask, makeLogger, runClock } from './helpers'

/* Lunes 4 de marzo de 2030, 00:00 (hora local). Los minutos de las pruebas se cuentan desde aquí */
const DAY = new Date(2030, 2, 4, 0, 0, 0, 0)
const HOUR = (h: number, m = 0) => h * 60 + m
const range = (from: number, to: number, step = 1) => {
	const result: number[] = []
	for (let v = from; v <= to; v += step) result.push(v)
	return result
}

const executorWith = (...tasks: Parameters<PTaskExecutor['set']>) => new PTaskExecutor({ tasks, logger: makeLogger().logger })

describe('programación con "every"', () => {
	for (const every of [1, 2, 5, 7, 45, 90]) {
		test(`every: ${every} ejecuta exactamente cada ${every} minutos`, async () => {
			const minutes = HOUR(12)
			const runs = await runClock(executorWith(fnTask('t', { every })), DAY, minutes)
			assert.deepEqual(runs.t, range(0, minutes - 1, every))
		})
	}

	test('respeta startTime y endTime (el fin es inclusivo)', async () => {
		const runs = await runClock(
			executorWith(fnTask('t', { every: 5, startTime: '10:03', endTime: '10:30' })),
			DAY, HOUR(24)
		)
		assert.deepEqual(runs.t, range(HOUR(10, 3), HOUR(10, 28), 5))
	})

	test('sin endTime se ejecuta hasta el final del día', async () => {
		const runs = await runClock(executorWith(fnTask('t', { every: 30, startTime: '22:00' })), DAY, HOUR(24))
		assert.deepEqual(runs.t, [HOUR(22), HOUR(22, 30), HOUR(23), HOUR(23, 30)])
	})
})

describe('programación con "hours" y "minutes"', () => {
	test('hours y minutes se combinan', async () => {
		const runs = await runClock(executorWith(fnTask('t', { hours: [9, 10], minutes: [0, 30] })), DAY, HOUR(12))
		assert.deepEqual(runs.t, [HOUR(9), HOUR(9, 30), HOUR(10), HOUR(10, 30)])
	})

	test('solo minutes: se ejecuta en esos minutos de cada hora', async () => {
		const runs = await runClock(executorWith(fnTask('t', { minutes: [15] })), DAY, HOUR(3))
		assert.deepEqual(runs.t, [15, 75, 135])
	})

	test('solo hours: se ejecuta cada minuto de esas horas', async () => {
		const runs = await runClock(executorWith(fnTask('t', { hours: [1] })), DAY, HOUR(3))
		assert.deepEqual(runs.t, range(HOUR(1), HOUR(1, 59)))
	})
})

describe('varias programaciones y varias tareas', () => {
	test('un arreglo de programaciones ejecuta si cualquiera coincide', async () => {
		const runs = await runClock(executorWith(fnTask('t', [{ minutes: [1] }, { minutes: [2] }])), DAY, HOUR(2, 30))
		assert.deepEqual(runs.t, [1, 2, 61, 62, 121, 122])
	})

	test('si coinciden varias programaciones en el mismo minuto, se ejecuta una sola vez', async () => {
		const runs = await runClock(executorWith(fnTask('t', [{ every: 1 }, { minutes: [0, 1, 2] }])), DAY, 3)
		assert.deepEqual(runs.t, [0, 1, 2])
	})

	test('una tarea sin programación no se ejecuta sola', async () => {
		const runs = await runClock(executorWith(fnTask('t', undefined)), DAY, 10)
		assert.equal(runs.t, undefined)
	})

	test('cada tarea sigue su propia programación', async () => {
		const runs = await runClock(executorWith(fnTask('a', { every: 2 }), fnTask('b', { every: 3 })), DAY, 7)
		assert.deepEqual(runs.a, [0, 2, 4, 6])
		assert.deepEqual(runs.b, [0, 3, 6])
	})
})

describe('vigencia (validity)', () => {
	test('startDate: no se ejecuta antes de la fecha de inicio (incluida)', async () => {
		const runs = await runClock(
			executorWith(fnTask('t', { every: 1, validity: { startDate: '2030-03-04 00:10' } })), DAY, 15
		)
		assert.deepEqual(runs.t, range(10, 14))
	})

	test('endDate: no se ejecuta después de la fecha de fin (incluida)', async () => {
		const runs = await runClock(
			executorWith(fnTask('t', { every: 1, validity: { endDate: '2030-03-04 00:05' } })), DAY, 10
		)
		assert.deepEqual(runs.t, range(0, 5))
	})

	test('una endDate solo con fecha equivale a las 00:00 de ese día', async () => {
		const runs = await runClock(
			executorWith(fnTask('t', { every: 1, validity: { endDate: '2030-03-04' } })), DAY, 5
		)
		assert.deepEqual(runs.t, [0])
	})

	test('con startDate futura nunca se ejecuta, con endDate pasada tampoco, y sin validity siempre', async () => {
		const runs = await runClock(executorWith(
			fnTask('futura', { every: 1, validity: { startDate: '2999-01-01' } }),
			fnTask('pasada', { every: 1, validity: { endDate: '2000-01-01' } }),
			fnTask('vigente', { every: 1, validity: { startDate: '2000-01-01', endDate: '2999-01-01' } }),
			fnTask('sin', { every: 1 }),
		), DAY, 3)
		assert.equal(runs.futura, undefined)
		assert.equal(runs.pasada, undefined)
		assert.deepEqual(runs.vigente, [0, 1, 2])
		assert.deepEqual(runs.sin, [0, 1, 2])
	})
})

describe('filtros de calendario (months, days, weekDays)', () => {
	const weekDay = DAY.getDay()
	const otherWeekDay = (weekDay + 1) % 7

	const ranOn = async (schedule: object) =>
		(await runClock(executorWith(fnTask('t', { every: 1, ...schedule })), DAY, 3)).t

	test('months', async () => {
		assert.deepEqual(await ranOn({ months: [3] }), [0, 1, 2])
		assert.equal(await ranOn({ months: [4, 5] }), undefined)
	})

	test('days', async () => {
		assert.deepEqual(await ranOn({ days: [4] }), [0, 1, 2])
		assert.equal(await ranOn({ days: [5] }), undefined)
	})

	test('weekDays', async () => {
		assert.deepEqual(await ranOn({ weekDays: [weekDay] }), [0, 1, 2])
		assert.equal(await ranOn({ weekDays: [otherWeekDay] }), undefined)
	})

	test('los filtros se combinan con AND', async () => {
		assert.deepEqual(await ranOn({ months: [3], days: [4], weekDays: [weekDay] }), [0, 1, 2])
		assert.equal(await ranOn({ days: [4], weekDays: [otherWeekDay] }), undefined)
		assert.equal(await ranOn({ months: [3], days: [5], weekDays: [weekDay] }), undefined)
	})
})

describe('validación de la programación al registrar la tarea', () => {
	const tryToSet = (schedule: unknown) => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		let error: Error | undefined
		try {
			executor.set({ id: 'tarea', schedule: schedule as never, command: () => { } })
		} catch (e) {
			error = e as Error
		}
		return { executor, error }
	}

	test('una programación válida se registra y queda normalizada en compiledSchedules', () => {
		const { executor, error } = tryToSet({ every: 5.9 })
		assert.equal(error, undefined)
		assert.equal(executor.tasks.tarea.compiledSchedules.length, 1)
		assert.equal((executor.tasks.tarea.compiledSchedules[0] as { every: number }).every, 5)
	})

	test('valores fuera de rango lanzan un error que indica el elemento y la tarea', () => {
		for (const schedule of [
			{ hours: [24] }, { hours: [-1] }, { minutes: [60] }, { days: [0] }, { days: [32] },
			{ months: [13] }, { weekDays: [7] }, { every: 0 }, { every: -3 },
		]) {
			const { error } = tryToSet(schedule)
			assert.ok(error, `debería rechazar ${JSON.stringify(schedule)}`)
			assert.match(error!.message, /elemento '0' \(ID tarea\)/)
		}
	})

	test('si un elemento del arreglo es inválido se indica su posición', () => {
		const { error } = tryToSet([{ every: 5 }, { hours: [99] }])
		assert.match(error!.message, /elemento '1' \(ID tarea\)/)
	})

	test('un valor que no es un objeto se rechaza', () => {
		assert.ok(tryToSet('cada minuto').error)
		assert.ok(tryToSet([5]).error)
	})

	test('una hora con formato inválido se rechaza', () => {
		assert.ok(tryToSet({ every: 5, startTime: '25:99' }).error)
		assert.ok(tryToSet({ every: 5, endTime: 'abc' }).error)
	})

	test('startTime posterior a endTime se rechaza (no se soportan rangos que cruzan la medianoche)', () => {
		const { error } = tryToSet({ every: 5, startTime: '22:00', endTime: '06:00' })
		assert.match(error!.message, /no puede ser posterior a 'endTime'/)
		assert.match(error!.message, /medianoche/)
	})

	test('startTime igual a endTime, o solo uno de los dos, es válido', () => {
		assert.equal(tryToSet({ every: 5, startTime: '10:00', endTime: '10:00' }).error, undefined)
		assert.equal(tryToSet({ every: 5, endTime: '06:00' }).error, undefined)
		assert.equal(tryToSet({ every: 5, startTime: '22:00' }).error, undefined)
	})

	test('una fecha de vigencia inválida se rechaza', () => {
		assert.ok(tryToSet({ every: 5, validity: { startDate: 'no es una fecha' } }).error)
	})

	test('set() es atómico: si una tarea es inválida no se registra ninguna del lote', () => {
		const executor = new PTaskExecutor({ logger: makeLogger().logger })
		assert.throws(() => executor.set(fnTask('buena', { every: 3 }), fnTask('mala', { hours: [25] })))
		assert.deepEqual(Object.keys(executor.tasks), [])
	})

	test('el constructor también valida', () => {
		assert.throws(() => new PTaskExecutor({ tasks: [fnTask('mala', { every: 0 })] }), /ID mala/)
	})

	test('toJSON de la tarea no expone estructuras internas', () => {
		const { executor } = tryToSet({ every: 5 })
		const json = JSON.parse(JSON.stringify(executor.tasks.tarea))
		assert.equal(json.id, 'tarea')
		for (const hidden of ['compiledSchedules', 'process', 'stopping']) assert.equal(hidden in json, false)
	})
})
