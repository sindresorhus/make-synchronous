import {Buffer} from 'node:buffer';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';
import timeSpan from 'time-span';
import inRange from 'in-range';
import makeSynchronousByChildprocess from './subprocess.js';
import makeSynchronousByWorker from './index.js';

// Run `body` in a child process with `makeSynchronous` imported from `file`, so a hang in the library shows up as a timeout instead of stalling the test run. Color is disabled, as the test runner sets `FORCE_COLOR`, which makes `console.log` color numbers.
const runScript = (file, body, {env, ...options} = {}) => childProcess.spawnSync(
	process.execPath,
	['--input-type=module', '-e', `import makeSynchronous from ${JSON.stringify(new URL(file, import.meta.url).href)};\n\n${body}\n`],
	{
		encoding: 'utf8',
		timeout: 10_000,
		...options,
		env: {...process.env, FORCE_COLOR: '0', ...env},
	},
);

// Throw `thrown` from a timer while the function is still running, which is a background error the reporter has to handle.
const runBackgroundThrow = (file, thrown) => runScript(file, `
	const function_ = makeSynchronous(async () => {
		await new Promise(resolve => {
			setTimeout(() => {
				throw ${thrown};
			}, 10);
			setTimeout(resolve, 50);
		});

		return 'done';
	});

	console.log('RESULT=' + function_());
`);

for (const {type, makeSynchronous, file} of [
	{type: 'childprocess', makeSynchronous: makeSynchronousByChildprocess, file: 'subprocess.js'},
	{type: 'worker', makeSynchronous: makeSynchronousByWorker, file: 'index.js'},
]) {
	for (const sourceType of ['function', 'string']) {
		test(`[${type}] runs an async function supplied as a ${sourceType}`, () => {
			const asynchronousFunction = async value => {
				const {default: delay} = await import('delay');
				await delay(200);
				return value;
			};

			const source = sourceType === 'string' ? asynchronousFunction.toString() : asynchronousFunction;
			const end = timeSpan();
			const result = makeSynchronous(source)('🦄');

			// The lower bound is the real assertion (the call blocks). The upper bound only catches hangs, so it is generous.
			assert.ok(inRange(end(), {start: 190, end: 10_000}));
			assert.equal(result, '🦄');
		});

		test(`[${type}] propagates an error from a ${sourceType}`, () => {
			const asynchronousThrowError = async () => {
				throw new TypeError('unicorn');
			};

			const run = makeSynchronous(sourceType === 'string' ? asynchronousThrowError.toString() : asynchronousThrowError);
			assert.throws(run, error => error instanceof TypeError && error.message === 'unicorn');
		});
	}

	test(`[${type}] resolves the function's dynamic imports from the current working directory`, t => {
		// The function is compiled in the worker or child module, so relative imports resolve from the current working directory, not this package.
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'make-synchronous-'));
		t.after(() => {
			fs.rmSync(directory, {recursive: true, force: true});
		});

		fs.writeFileSync(path.join(directory, 'marker.js'), 'export default "from-cwd";\n');

		const {stdout} = runScript(file, `
			const result = makeSynchronous(async () => {
				const {default: marker} = await import('./marker.js');
				return marker;
			})();

			console.log('MARKER=' + result);
		`, {cwd: directory});

		t.assert.match(stdout, /MARKER=from-cwd/v);
	});

	test(`[${type}] propagates falsy thrown values`, () => {
		// A falsy thrown value must be rethrown, not mistaken for a result.
		const throwValue = makeSynchronous(async value => {
			throw value;
		});

		const notThrown = Symbol('not thrown');
		const values = [undefined, null, 0, -0, 0n, '', false, NaN];
		const thrownValues = values.map(value => {
			try {
				throwValue(value);
			} catch (error) {
				return error;
			}

			return notThrown;
		});

		assert.deepEqual(thrownValues, values);
	});

	test(`[${type}] propagates falsy values thrown while evaluating source`, () => {
		assert.throws(() => {
			makeSynchronous('(() => { throw 0; })()')();
		}, error => error === 0);
	});

	test(`[${type}] returns falsy values`, () => {
		// A falsy returned value must be returned, not mistaken for an error.
		assert.deepEqual(makeSynchronous(async () => [undefined, null, 0, -0, 0n, '', false, NaN])(), [undefined, null, 0, -0, 0n, '', false, NaN]);
	});

	test(`[${type}] round-trips arguments and return values`, () => {
		const value = {
			date: new Date(0),
			map: new Map([['a', 1]]),
			set: new Set([1, 2]),
			big: 1n,
			bytes: new Uint8Array([1, 2, 3]),
			nested: {array: [1, [2, [3]]]},
			text: 'héllo 🦄',
		};
		assert.deepEqual(makeSynchronous(async input => input)(value), value);
	});

	test(`[${type}] transfers a Buffer as a Uint8Array`, () => {
		// Structured cloning does not keep the `Buffer` subclass, which is documented. A string source, as the function cannot access this scope.
		const result = makeSynchronous('async () => Buffer.from("hello")')();

		assert.equal(result.constructor, Uint8Array);
		assert.deepEqual([...result], [...Buffer.from('hello')]);
	});

	test(`[${type}] clones the arguments instead of sharing them`, () => {
		const mutate = makeSynchronous(async object => {
			object.mutated = true;
			return object;
		});

		const input = {};
		assert.deepEqual(mutate(input), {mutated: true});
		assert.deepEqual(input, {});
	});

	test(`[${type}] does not leak process.env changes back`, () => {
		// A string source, as the function cannot access this scope.
		makeSynchronous(`async () => {
			process.env.MAKE_SYNCHRONOUS_LEAK = 'yes';
			return 'done';
		}`)();

		assert.equal(process.env.MAKE_SYNCHRONOUS_LEAK, undefined);
	});

	test(`[${type}] keeps multiple wrapped functions independent`, () => {
		const double = makeSynchronous(async number => number * 2);
		const triple = makeSynchronous(async number => number * 3);

		assert.deepEqual([double(1), triple(1), double(2), triple(2)], [2, 3, 4, 6]);
	});

	test(`[${type}] blocks all other code until the function is done`, async () => {
		const function_ = makeSynchronous(async () => {
			const {default: delay} = await import('delay');

			await delay(100);

			return 'function';
		});

		const order = [];
		const timer = new Promise(resolve => {
			setTimeout(() => {
				order.push('timer');
				resolve();
			}, 10);
		});

		order.push('before');
		const result = function_();
		order.push(result, 'after');
		assert.deepEqual(order, ['before', 'function', 'after']);

		await timer;
		assert.deepEqual(order, ['before', 'function', 'after', 'timer']);
	});

	test(`[${type}] preserves error name, message, and cause`, () => {
		assert.throws(
			() => {
				makeSynchronous(async () => {
					throw new TypeError('outer', {cause: new RangeError('inner')});
				})();
			},
			error => {
				assert.ok(error instanceof TypeError);
				assert.equal(error.name, 'TypeError');
				assert.equal(error.message, 'outer');
				assert.ok(error.cause instanceof RangeError);
				assert.equal(error.cause.message, 'inner');
				return true;
			},
		);
	});

	test(`[${type}] preserves a custom error's name`, () => {
		// Serialization flattens a custom error subclass to a plain `Error`, so the name must be carried over explicitly.
		assert.throws(
			() => {
				makeSynchronous(`async () => {
					class MyError extends Error {
						constructor(message) {
							super(message);
							this.name = 'MyError';
						}
					}

					throw new MyError('custom');
				}`)();
			},
			{
				name: 'MyError',
				message: 'custom',
			},
		);
	});

	test(`[${type}] preserves a thrown DOMException's name and message`, () => {
		// `v8.serialize` drops both on a `DOMException`, so the subprocess must carry them separately.
		assert.throws(
			() => {
				makeSynchronous('async () => { throw new DOMException("the message", "AbortError"); }')();
			},
			{
				name: 'AbortError',
				message: 'the message',
			},
		);
	});

	test(`[${type}] rethrows a non-error thrown object as is`, () => {
		assert.throws(
			() => {
				makeSynchronous(async () => {
					// eslint-disable-next-line no-throw-literal
					throw {name: 'Foo', message: 'bar'};
				})();
			},
			error => {
				assert.ok(!(error instanceof Error));
				assert.deepEqual(error, {name: 'Foo', message: 'bar'});
				return true;
			},
		);
	});

	for (const property of ['name', 'message']) {
		test(`[${type}] ignores non-enumerable ${property} properties on thrown objects`, () => {
			assert.throws(() => {
				makeSynchronous(async propertyName => {
					throw Object.defineProperty({status: 503}, propertyName, {
						get() {
							throw new Error(`${propertyName} getter ran`);
						},
					});
				})(property);
			}, error => {
				assert.deepEqual(error, {status: 503});
				return true;
			});
		});
	}

	test(`[${type}] ignores trailing whitespace and semicolons in a source string`, () => {
		// A source string read from a file usually ends with a semicolon and a newline, which are not valid inside the parentheses the function is wrapped in.
		assert.equal(makeSynchronous('async () => 42;\n')(), 42);
		assert.equal(makeSynchronous('async method() { return 43; };\n')(), 43);
	});

	test(`[${type}] supports a trailing line comment in a source string`, () => {
		assert.equal(makeSynchronous('async () => 42 // comment\n')(), 42);
		assert.equal(makeSynchronous('async method() { return 43; } // comment\n')(), 43);
	});

	test(`[${type}] accepts semicolons before trailing comments in a source string`, () => {
		assert.equal(makeSynchronous('async () => 42; // comment\n')(), 42);
		assert.equal(makeSynchronous('async method() { return 43; }; /* comment */\n')(), 43);
		assert.equal(makeSynchronous('async () => "keep; // this"')(), 'keep; // this');
		assert.equal(makeSynchronous('async () => "keep; // this"; // comment; // text\n/* more */')(), 'keep; // this');
	});

	test(`[${type}] supports method shorthand`, () => {
		// A method has no \`function\` keyword, so it is not a valid expression on its own.
		const object = {
			async method() {
				return 42;
			},
		};

		assert.equal(makeSynchronous(object.method)(), 42);
		assert.equal(makeSynchronous('async method() { return 43; }')(), 43);
	});

	test(`[${type}] supports a nested make-synchronous call`, () => {
		// A library that uses make-synchronous itself must keep working inside a make-synchronous function.
		const {stdout} = runScript(file, `
			const nested = makeSynchronous(async () => {
				const {default: makeSynchronousNested} = await import(${JSON.stringify(new URL(file, import.meta.url).href)});
				return makeSynchronousNested(async () => 42)();
			});

			console.log('NESTED=' + nested());
		`);

		assert.match(stdout, /NESTED=42/v);
	});

	test(`[${type}] rejects a returned function`, () => {
		assert.throws(
			() => {
				makeSynchronous(async () => () => 'nope')();
			},
			{message: /could not be cloned/v},
		);
	});

	test(`[${type}] rejects a returned Proxy without calling its prototype trap`, () => {
		assert.throws(() => {
			makeSynchronous(async () => new Proxy({}, {
				getPrototypeOf() {
					throw new Error('prototype trap ran');
				},
			}))();
		}, {name: 'DataCloneError'});
	});

	test(`[${type}] reports a clone error for an untransferable thrown value`, () => {
		// A thrown symbol cannot be cloned. The caller must get the clone error, not an internal failure.
		assert.throws(
			() => {
				makeSynchronous('async () => { throw Symbol("boom"); }')();
			},
			{message: /could not be cloned/v},
		);
	});

	test(`[${type}] rejects host objects instead of silently emptying them`, () => {
		// A plain `v8.serialize` would turn a `URL` into an empty object. Both directions must reject it, like structured cloning does, with the same error details as the other variant.
		assert.throws(
			() => {
				makeSynchronous(async () => new URL('https://example.com'))();
			},
			{name: 'DataCloneError', message: /clone/iv},
		);

		assert.throws(
			() => {
				makeSynchronous(async value => value)(new URL('https://example.com'));
			},
			{name: 'DataCloneError', message: /clone/iv},
		);
	});

	test(`[${type}] reports a background throw of a non-error value`, () => {
		// The background error reporter must not throw itself, as a throw inside an `uncaughtException` handler kills the child or worker, which loses the call. A symbol cannot be formatted with a template literal, and a custom inspect function is user code that can throw.
		const symbol = runBackgroundThrow(file, 'Symbol("boom")');
		assert.equal(symbol.status, 0, 'the main process should not crash');
		assert.match(symbol.stdout, /RESULT=done/v);
		assert.match(symbol.stderr, /Symbol\(boom\)/v);

		const customInspect = runBackgroundThrow(file, '{[Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("inspect boom"); }}');
		assert.equal(customInspect.status, 0, 'the main process should not crash');
		assert.match(customInspect.stdout, /RESULT=done/v);
		assert.match(customInspect.stderr, /nodejs\.util\.inspect\.custom/v);
	});

	test(`[${type}] survives a background error that cannot be formatted`, () => {
		const {status, stdout, stderr} = runBackgroundThrow(file, `new (class extends Map {
			*[Symbol.iterator]() {
				throw new Error('formatting failed');
			}
		})([[1, 2]])`);

		assert.equal(status, 0, stderr);
		assert.match(stdout, /RESULT=done/v);
		assert.match(stderr, /background error/iv);
	});

	test(`[${type}] runs multiple times`, () => {
		const identity = makeSynchronous(value => Promise.resolve(value));
		assert.deepEqual([identity(0), identity(1)], [0, 1]);
	});
}

test('[worker] keeps module state between calls, as the worker is reused', () => {
	const count = makeSynchronousByWorker(`async () => {
		globalThis.makeSynchronousCount = (globalThis.makeSynchronousCount ?? 0) + 1;
		return globalThis.makeSynchronousCount;
	}`);

	assert.deepEqual([count(), count()], [1, 2]);
});

test('[worker] supports calls from argument getters', () => {
	const identity = makeSynchronousByWorker(async value => value);
	const value = {
		get nested() {
			return identity(42);
		},
	};

	assert.deepEqual(identity(value), {nested: 42});
	assert.equal(identity(43), 43);
});

test('[childprocess] starts a fresh process for every call', () => {
	const count = makeSynchronousByChildprocess(`async () => {
		globalThis.makeSynchronousCount = (globalThis.makeSynchronousCount ?? 0) + 1;
		return globalThis.makeSynchronousCount;
	}`);

	assert.deepEqual([count(), count()], [1, 1]);
});

test('[worker] transfers a Blob', () => {
	assert.ok(makeSynchronousByWorker(async () => new Blob(['hello']))() instanceof Blob);
});

// `v8.serialize` turns a `Blob` into an empty object, which is silent data loss, so both directions must report it instead.
for (const [type, create] of [
	['Blob', () => new Blob(['hello'])],
	['File', () => new File(['hello'], 'hello.txt')],
]) {
	test(`[childprocess] rejects a ${type} as an argument, result, or thrown value`, () => {
		const expectedError = {name: 'TypeError', message: /Blob/v};
		const identity = makeSynchronousByChildprocess(async value => value);
		const returnValue = makeSynchronousByChildprocess(create);
		const throwValue = makeSynchronousByChildprocess(`async () => { throw (${create})(); }`);

		assert.throws(() => identity(create()), expectedError);
		assert.throws(returnValue, expectedError);
		assert.throws(throwValue, expectedError);
	});
}

test('[childprocess] rejects a native Blob argument when the caller replaces global Blob', () => {
	const {status, stderr} = runScript('subprocess.js', `
		import assert from 'node:assert/strict';

		const blob = new Blob(['hello']);
		Reflect.set(globalThis, 'Blob', class {});
		assert.throws(() => makeSynchronous(async value => value)(blob), {name: 'TypeError', message: /Blob/});
	`);

	assert.equal(status, 0, stderr);
});

test('[childprocess] rejects a native Blob result when the function replaces global Blob', () => {
	assert.throws(() => {
		makeSynchronousByChildprocess(async () => {
			const blob = new Blob(['hello']);
			Reflect.set(globalThis, 'Blob', class {});
			return blob;
		})();
	}, {name: 'TypeError', message: /Blob/v});
});

test('[childprocess] accepts ordinary objects with custom Blob and File tags', () => {
	const update = makeSynchronousByChildprocess(async value => ({...value, [Symbol.toStringTag]: 'File'}));
	assert.deepEqual(update({value: 42, [Symbol.toStringTag]: 'Blob'}), {value: 42});
});

test('[childprocess] returns other values without global Blob', () => {
	assert.equal(makeSynchronousByChildprocess(async () => {
		Reflect.deleteProperty(globalThis, 'Blob');
		return 42;
	})(), 42);
});

test('[childprocess] resolves its own dependencies regardless of cwd', () => {
	// The child must not resolve anything from the cwd (which may not have this package's dependencies, for example under pnpm).
	const {stdout} = runScript('subprocess.js', `
		console.log(makeSynchronous(async () => 42)());
	`, {cwd: os.tmpdir()});

	assert.equal(stdout.trim(), '42');
});

test('[worker] keeps working after the function leaves a failing async operation', () => {
	// A leftover rejected promise must not kill the cached worker, or every later call would block forever.
	const {stdout} = runScript('index.js', `
		const function_ = makeSynchronous(async number => {
			if (number === 1) {
				Promise.reject(new Error('late boom'));
			}
			return number * 10;
		});

		console.log('first', function_(1));
		setTimeout(() => {
			try {
				console.log('second', function_(2));
			} catch (error) {
				console.log('second threw', error?.message);
			}
		}, 200);
	`);

	assert.match(stdout, /first 10/v);
	assert.match(stdout, /second 20/v);
});

test('[worker] keeps working after the function leaves a throwing timer', () => {
	// A throwing timer is an `uncaughtException` (not an `unhandledRejection`) that fires after the call returned. It must be isolated too.
	const {stdout, status} = runScript('index.js', `
		const function_ = makeSynchronous(async number => {
			if (number === 1) {
				setTimeout(() => {
					throw new Error('late throw');
				}, 10);
			}
			return number * 10;
		});

		console.log('first', function_(1));
		setTimeout(() => {
			try {
				console.log('second', function_(2));
				console.log('third', function_(3));
			} catch (error) {
				console.log('later call threw', error?.message);
			}
		}, 200);
	`);

	assert.equal(status, 0, 'the main process should not crash');
	assert.match(stdout, /first 10/v);
	assert.match(stdout, /second 20/v);
	assert.match(stdout, /third 30/v);
});

test('[worker] recovers when the function closes the result port', () => {
	// When the function closes the port, the worker sends no result but still releases the semaphore. The caller must get a clear error, and later calls must still work.
	const {stdout, status} = runScript('index.js', `
		const function_ = makeSynchronous(async number => {
			if (number === 1) {
				const {workerData} = await import('node:worker_threads');
				workerData.workerPort.close();
			}
			return number;
		});

		try {
			console.log('first returned', function_(1));
		} catch (error) {
			console.log('first threw', error.message);
		}

		console.log('second returned', function_(2));
	`);

	assert.equal(status, 0, 'the main process should not crash');
	assert.match(stdout, /first threw The make-synchronous worker stopped without returning a result/v);
	assert.match(stdout, /second returned 2/v);
});

test('[worker] accepts consecutive calls after the function closes parentPort', () => {
	// The second call must work even when the caller cannot process worker exit events between calls.
	const {stdout, status} = runScript('index.js', `
		const function_ = makeSynchronous(async number => {
			if (number === 1) {
				const {parentPort} = await import('node:worker_threads');
				parentPort.close();
			}

			return number;
		});

		console.log('first', function_(1));
		console.log('second', function_(2));
	`);

	assert.equal(status, 0, 'the main process should not be killed for hanging');
	assert.match(stdout, /first 1/v);
	assert.match(stdout, /second 2/v);
});

test('[worker] discards a message the function posts on the result port', () => {
	// The function can reach the result port. A message it posts there must not be returned as this call's result or shift the result of a later call.
	const {stdout, status} = runScript('index.js', `
		const function_ = makeSynchronous(async number => {
			if (number === 1) {
				const {workerData} = await import('node:worker_threads');
				workerData.workerPort.postMessage('extra');
			}

			return number * 10;
		});

		console.log('first', function_(1));
		console.log('second', function_(2));
		console.log('third', function_(3));
	`);

	assert.equal(status, 0);
	assert.match(stdout, /first 10/v);
	assert.match(stdout, /second 20/v);
	assert.match(stdout, /third 30/v);
});

test('[worker] does not hang when the function calls process.exit', () => {
	// Exiting the worker would leave the main thread blocked forever. This also applies to a string source that exits while it is compiled.
	const {stdout} = runScript('index.js', `
		for (const source of ['async () => { process.exit(0); }', '(process.exit(0), async () => {})']) {
			try {
				makeSynchronous(source)();
				console.log('NO-THROW');
			} catch (error) {
				console.log('THREW', error?.message);
			}
		}
	`);

	assert.equal(stdout.match(/THREW process\.exit\(\) is not allowed/gv)?.length, 2, stdout);
});

test('[worker] blocks process.exit from an ESM namespace import', () => {
	const {status, stdout} = runScript('index.js', `
		try {
			makeSynchronous(async () => {
				const process = await import('node:process');
				process.exit(0);
			})();
		} catch (error) {
			console.log(error.message);
		}
	`);

	assert.equal(status, 0);
	assert.match(stdout, /process\.exit\(\) is not allowed/v);
});

test('[worker] does not crash the main process on a later worker error', () => {
	// The subprocess variant isolates a leftover rejection in the child. The worker must isolate it too.
	const {stdout, status} = runScript('index.js', `
		const result = makeSynchronous(async () => {
			Promise.reject(new Error('late boom'));
			return 'done';
		})();

		console.log('got', result);
		setTimeout(() => console.log('MAIN-STILL-ALIVE'), 200);
	`);

	assert.equal(status, 0, 'the main process should not crash');
	assert.match(stdout, /got done/v);
	assert.match(stdout, /MAIN-STILL-ALIVE/v);
});

test('[worker] can await writes to stdout and stderr', () => {
	const {status, stdout, stderr} = runScript('index.js', String.raw`
		const result = makeSynchronous(async () => {
			const {stderr} = await import('node:process');
			await Promise.all([
				new Promise(resolve => process.stdout.write('worker stdout\n', resolve)),
				new Promise(resolve => stderr.write('worker stderr\n', resolve)),
			]);
			return 42;
		})();

		console.log('RESULT=' + result);
	`, {timeout: 5000});

	assert.equal(status, 0, stderr);
	assert.equal(stdout, 'worker stdout\nRESULT=42\n');
	assert.equal(stderr, 'worker stderr\n');
});

test('[worker] forwards decoded bytes to the caller’s output hook', () => {
	const {status, stderr} = runScript('index.js', `
		const chunks = [];
		process.stdout.write = chunk => {
			chunks.push([Buffer.isBuffer(chunk), chunk.toString()]);
			return true;
		};

		makeSynchronous(async () => {
			process.stdout.write(Buffer.from('A'));
			process.stdout.write('42', 'hex');
		})();

		console.error(JSON.stringify(chunks));
	`);

	assert.equal(status, 0, stderr);
	assert.deepEqual(JSON.parse(stderr), [[true, 'A'], [true, 'B']]);
});

for (const startNextCall of [false, true]) {
	test(`[worker] pauses background writes under backpressure until ${startNextCall ? 'the next call' : 'drain'}`, () => {
		const {status, stderr} = runScript('index.js', `
			import assert from 'node:assert/strict';

			const state = new Int32Array(new SharedArrayBuffer(8));
			const writeObserved = Promise.withResolvers();
			const {stdout} = process;
			const write = stdout.write.bind(stdout);
			stdout.cork();
			stdout.write = (...arguments_) => {
				const canWriteMore = write(...arguments_);
				writeObserved.resolve(canWriteMore);
				return canWriteMore;
			};

			const run = makeSynchronous(async (state, size) => {
				if (state === undefined) {
					await new Promise(resolve => process.stdout.write('during next call', resolve));
					return 42;
				}

				setImmediate(() => {
					process.stdout.write(Buffer.alloc(size, 65), () => {
						Atomics.store(state, 1, 1);
						Atomics.notify(state, 1);
					});
					setImmediate(() => {
						Atomics.store(state, 0, 1);
						Atomics.notify(state, 0);
					});
				});
			});
			run(state, stdout.writableHighWaterMark + 1);

			const keepAlive = setTimeout(() => {}, 3000);
			assert.equal(await writeObserved.promise, false);
			await Atomics.waitAsync(state, 0, 0).value;
			assert.equal(Atomics.load(state, 1), 0, 'the write callback ran while the destination was stalled');
			if (${startNextCall}) {
				assert.equal(run(), 42);
				assert.equal(Atomics.load(state, 1), 1);
			}

			stdout.uncork();
			await Atomics.waitAsync(state, 1, 0).value;
			assert.equal(Atomics.load(state, 1), 1);
			clearTimeout(keepAlive);
		`);

		assert.equal(status, 0, stderr);
	});
}

test('[worker] copies only the visible bytes of output slices', () => {
	const {status, stdout, stderr} = runScript('index.js', `
		const write = process.stdout.write.bind(process.stdout);
		process.stdout.write = chunk => write(chunk.toString() + ':' + chunk.buffer.byteLength);

		makeSynchronous(async () => {
			const bytes = Buffer.alloc(1024 * 1024);
			bytes.write('hello', 100);
			process.stdout.write(bytes.subarray(100, 105));
		})();
	`);

	assert.equal(status, 0, stderr);
	assert.equal(stdout, 'hello:5');
});

test('[worker] flushes output before a synchronous throw with a pending background write', () => {
	const {status, stdout, stderr} = runScript('index.js', `
		const state = new Int32Array(new SharedArrayBuffer(4));
		const run = makeSynchronous(state => {
			if (state) {
				setImmediate(() => {
					process.stdout.write('background ');
					Atomics.store(state, 0, 1);
					Atomics.notify(state, 0);
				});
				return Promise.resolve();
			}

			process.stdout.write('before throw ');
			throw new Error('caught');
		});

		run(state);
		Atomics.wait(state, 0, 0);
		try {
			run();
		} catch (error) {
			console.log(error.message);
		}
	`);

	assert.equal(status, 0, stderr);
	assert.equal(stdout, 'background before throw caught\n');
});

test('[worker] snapshots shared bytes before acknowledging a write', () => {
	const {status, stdout, stderr} = runScript('index.js', `
		makeSynchronous(async () => {
			const bytes = new Uint8Array(new SharedArrayBuffer(1));
			bytes[0] = 0x41;
			await new Promise(resolve => process.stdout.write(bytes, resolve));
			bytes[0] = 0x42;
		})();
	`);

	assert.equal(status, 0, stderr);
	assert.equal(stdout, 'A');
});

test('[worker] returns after forwarding output from the completed call', () => {
	const {status, stdout, stderr} = runScript('index.js', String.raw`
		const barrier = new Int32Array(new SharedArrayBuffer(8));
		const lateOutput = Promise.withResolvers();
		const write = process.stdout.write.bind(process.stdout);
		process.stdout.write = (chunk, ...arguments_) => {
			const message = chunk.toString();
			if (message === 'first\n') {
				Atomics.store(barrier, 0, 1);
				Atomics.notify(barrier, 0);
				Atomics.wait(barrier, 1, 0, 3000);
			}

			if (message === 'late\n') {
				lateOutput.resolve();
			}

			return write(chunk, ...arguments_);
		};

		const run = makeSynchronous(async barrier => {
			process.stdout.write('first\n');
			setImmediate(() => {
				Atomics.wait(barrier, 0, 0);
				process.stdout.write('late\n');
				Atomics.store(barrier, 1, 1);
				Atomics.notify(barrier, 1);
			});
			return 42;
		});

		console.log('RESULT=' + run(barrier));
		const keepAlive = setTimeout(() => {}, 2000);
		await lateOutput.promise;
		clearTimeout(keepAlive);
	`);

	assert.equal(status, 0, stderr);
	assert.equal(stdout, 'first\nRESULT=42\nlate\n');
});

test('[worker] does not hang when the function cannot be compiled', () => {
	// Invalid source must throw, never block the main thread.
	const {stdout} = runScript('index.js', `
		try {
			makeSynchronous('not valid JavaScript {{{')();
			console.log('DID-NOT-THROW');
		} catch (error) {
			console.log('THREW', error.name);
		}
	`);

	assert.match(stdout, /THREW SyntaxError/v);
});

test('[childprocess] throws when the function cannot be compiled', () => {
	// Invalid source must surface as an error, not silently yield \`undefined\`.
	assert.throws(
		() => {
			makeSynchronousByChildprocess('this is not valid JavaScript {{{')();
		},
		{name: 'SyntaxError'},
	);
});

test('[childprocess] does not truncate the function stderr output', () => {
	// The child exits right after sending the result. A plain `process.exit` would drop pending stderr writes.
	const {stderr} = runScript('subprocess.js', String.raw`
		makeSynchronous(async () => {
			for (let index = 0; index < 200; index++) {
				process.stderr.write('E'.repeat(1024) + '\n');
			}

			return 'done';
		})();
	`, {maxBuffer: 50 * 1024 * 1024});

	assert.equal(stderr.match(/E{1024}/gv)?.length, 200);
});

test('[childprocess] tolerates output that looks like a result delimiter', () => {
	// Output that resembles a former result delimiter passes through stdout unchanged.
	const {stdout} = runScript('subprocess.js', `
		const result = makeSynchronous(async () => {
			console.log('@@[' + 'x'.repeat(32) + ']@@');
			return 'result';
		})();

		console.log('RESULT=' + result);
	`);

	assert.equal(stdout, `@@[${'x'.repeat(32)}]@@\nRESULT=result\n`);
});

test('[childprocess] replays the function output byte for byte', () => {
	// The child's streams are read as bytes, so output that is not valid UTF-8 must not be decoded and replaced with U+FFFD.
	const {stdout, stderr} = runScript('subprocess.js', `
		makeSynchronous(async () => {
			process.stdout.write(Buffer.from([0xFF, 0xFE, 0x00, 0x41]));
			process.stderr.write(Buffer.from([0x80, 0x81]));
			return 'done';
		})();
	`, {encoding: undefined});

	assert.deepEqual([...stdout], [0xFF, 0xFE, 0x00, 0x41]);
	assert.deepEqual([...stderr], [0x80, 0x81]);
});

test('[childprocess] keeps stdout writes separate from the result', () => {
	// Write independently to the same descriptor between stream writes, as a process with inherited stdout can do.
	const {status, stdout, stderr} = runScript('subprocess.js', String.raw`
		const result = makeSynchronous(async () => {
			const {writeSync} = await import('node:fs');
			const originalWrite = process.stdout.write.bind(process.stdout);
			process.stdout.write = (...arguments_) => {
				const written = originalWrite(...arguments_);
				writeSync(1, 'OTHER\n');
				return written;
			};
			process.stdout.write('FUNCTION\n');
			return 'result';
		})();
		console.log('RESULT=' + result);
	`);

	assert.equal(status, 0, stderr);
	assert.equal(stdout, 'FUNCTION\nOTHER\nRESULT=result\n');
});

test('[childprocess] replays function output written after the result', () => {
	// The function's immediate runs after it returns the result and before the child drains its output and exits.
	const {status, stdout} = runScript('subprocess.js', String.raw`
		const result = makeSynchronous(async () => {
			setImmediate(() => {
				process.stdout.write('AFTER-THE-RESULT\n');
			});
			return 'done';
		})();
		console.log('RESULT=' + result);
	`);

	assert.equal(status, 0);
	assert.equal(stdout, 'AFTER-THE-RESULT\nRESULT=done\n');
});

test('[childprocess] keeps a large result when the function leaves a failing async operation', () => {
	// A leftover rejection must not kill the child before the result is flushed. It is reported on stderr instead.
	const {stdout, stderr} = runScript('subprocess.js', `
		const result = makeSynchronous(async () => {
			Promise.reject(new Error('dangling'));
			return 'x'.repeat(1_000_000);
		})();

		console.log('LENGTH=' + result.length);
	`);

	assert.match(stdout, /LENGTH=1000000/v);
	assert.match(stderr, /Error: dangling/v);
});

test('[childprocess] handles a large result without ENOBUFS', () => {
	// This size used to fail with ENOBUFS, when hex encoding doubled it past the old 100 MB buffer. The bytes are verified on the receiving side, so corruption cannot pass on length alone.
	const size = 51 * 1024 * 1024;
	const {stdout} = runScript('subprocess.js', `
		const result = makeSynchronous(async () => {
			const bytes = new Uint8Array(${size});
			for (let index = 0; index < bytes.length; index++) {
				bytes[index] = index % 251;
			}
			return bytes;
		})();

		let intact = result.length === ${size};
		for (let index = 0; intact && index < result.length; index++) {
			intact = result[index] === index % 251;
		}

		console.log('RESULT=' + result.length + ':' + (intact ? 'INTACT' : 'CORRUPT'));
	`, {timeout: 60_000});

	assert.ok(stdout.includes(`RESULT=${size}:INTACT`), `large result should survive intact, got: ${JSON.stringify(stdout.slice(0, 100))}`);
});

test('[childprocess] returns even if the function leaves a handle open', () => {
	// A timer left running must not keep the child alive and hang the caller.
	const {stdout} = runScript('subprocess.js', `
		const result = makeSynchronous(async () => {
			setInterval(() => {}, 1000);
			return 'done';
		})();

		console.log(result);
	`);

	assert.equal(stdout.trim(), 'done');
});

test('[childprocess] returns when the function mocks setImmediate', () => {
	const {status, stdout} = runScript('subprocess.js', `
		const result = makeSynchronous(async () => {
			const {mock} = await import('node:test');
			mock.timers.enable({apis: ['setImmediate']});
			setTimeout(() => console.log('shutdown did not run'), 1000);
			return 'done';
		})();
		console.log(result);
	`);

	assert.equal(status, 0);
	assert.equal(stdout.trim(), 'done');
});

test('[childprocess] throws a clear error when the child exits without a result', () => {
	// The error must name the exit status, not silently yield \`undefined\`.
	assert.throws(
		() => {
			makeSynchronousByChildprocess('async () => { process.exit(0); }')();
		},
		{message: /failed to return a result \(exit status: 0, signal: null\)/v},
	);
});

test('[childprocess] rejects a second result payload', () => {
	// A source string can call the child's internal `send` itself. Two payloads must be an error, not "first one wins".
	const {stdout} = runScript('subprocess.js', `
		try {
			makeSynchronous('send({ok: true, result: "smuggled"})')();
			console.log('NO-THROW');
		} catch (error) {
			console.log('THREW ' + error.message);
		}
	`);

	assert.match(stdout, /THREW The subprocess failed to return a result/v);
});

test('[childprocess] strips debug flags from NODE_OPTIONS', () => {
	const {stdout} = runScript('subprocess.js', `
		const inspectorUrl = makeSynchronous(async () => {
			const {default: inspector} = await import('node:inspector');
			return inspector.url();
		})();

		console.log('INSPECTOR=' + inspectorUrl);
	`, {env: {NODE_OPTIONS: '--inspect=127.0.0.1:0'}});

	assert.match(stdout, /INSPECTOR=undefined/v);
});
