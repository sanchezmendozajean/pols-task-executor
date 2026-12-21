/**
 * Script de apoyo para las pruebas de tareas de tipo comando. Se ejecuta como proceso hijo:
 *   node child.js <modo> [argumento]
 */
import { spawn } from 'child_process'

const [mode, arg] = process.argv.slice(2)

/**
 * Lanza un proceso nieto que no termina, e imprime su pid para que la prueba pueda comprobar si sigue vivo.
 * Va "detached" a propósito: en Windows, libuv agrupa los procesos que lanza Node en un "job object" que los termina
 * junto con su padre, y entonces un nieto moriría solo, sin que la prueba comprobara que se mata todo el árbol.
 * Un nieto "detached" se comporta como un demonio: solo muere si se le mata explícitamente.
 */
const spawnGrandchild = () => {
	const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true })
	grandchild.unref()
	console.log(`GRANDCHILD ${grandchild.pid}`)
}

switch (mode) {
	/* Salida con líneas CRLF, una línea cortada entre dos escrituras, líneas vacías, sangría y última línea sin salto */
	case 'lines':
		process.stdout.write('uno\ndos\r\ntr')
		setTimeout(() => process.stdout.write('es\n\n   con sangría\nsin salto final'), 150)
		setTimeout(() => process.stderr.write('err1\nerr2\n'), 250)
		setTimeout(() => process.exit(0), 500)
		break

	/* Un carácter multibyte partido entre dos escrituras */
	case 'utf8': {
		const buffer = Buffer.from('ñandú ✓ áéí\n')
		process.stdout.write(buffer.subarray(0, 2))
		setTimeout(() => {
			process.stdout.write(buffer.subarray(2))
			setTimeout(() => process.exit(0), 100)
		}, 100)
		break
	}

	/* Termina con el código indicado */
	case 'exit':
		process.exit(Number(arg))
		break

	/* Imprime los argumentos recibidos, separados por "|" */
	case 'echo':
		console.log(process.argv.slice(3).join('|'))
		break

	/* Imprime el directorio de trabajo */
	case 'cwd':
		console.log(`CWD ${process.cwd()}`)
		break

	/* Termina tras una espera (ms) */
	case 'wait':
		setTimeout(() => process.exit(0), Number(arg))
		break

	/* Proceso con un proceso nieto, ambos de larga duración */
	case 'tree':
		spawnGrandchild()
		setInterval(() => { }, 1000)
		break

	/* Igual que "tree", pero ignora SIGTERM (solo se puede cerrar con SIGKILL) */
	case 'stubborn':
		process.on('SIGTERM', () => { })
		spawnGrandchild()
		console.log('READY')
		setInterval(() => { }, 1000)
		break
}
