import {Buffer} from 'node:buffer';
import {syncBuiltinESMExports} from 'node:module';
import process from 'node:process';
import {
	workerData,
	receiveMessageOnPort,
	Worker,
} from 'node:worker_threads';
import {
	compileFunction,
	installBackgroundErrorHandlers,
	reportBackgroundError,
	sendResult,
	unwrapResult,
} from './shared.js';

// Receive messages up to and including the one tagged with `callId`, leaving later messages in the port.
function receiveCallMessages(port, callId) {
	const earlierMessages = [];
	let received = receiveMessageOnPort(port);
	while (received !== undefined && received.message?.callId !== callId) {
		earlierMessages.push(received.message);
		received = receiveMessageOnPort(port);
	}

	return {callMessage: received?.message, earlierMessages};
}

function writeWorkerOutput({streamName, chunks}, acknowledge) {
	const stream = process[streamName];
	for (const [index, chunk] of chunks.entries()) {
		const callback = index === chunks.length - 1 ? acknowledge : undefined;
		if (stream.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), callback) !== false) {
			callback?.();
		}
	}
}

function forwardWorkerOutput(outputPort) {
	outputPort.on('message', ({batchId, ...output}) => {
		if (batchId === undefined) {
			return;
		}

		// This can acknowledge a batch twice. The worker ignores the second one.
		writeWorkerOutput(output, () => {
			outputPort.postMessage({batchId});
		});
	});
	outputPort.unref();
}

function setupWorker(source, evaluate) {
	const {workerPort, workerOutputPort} = workerData;
	const scheduleCallback = queueMicrotask;

	// Exiting the worker would block the main thread in `Atomics.wait` forever. It is installed before compiling, so it also covers a string source that exits while it is compiled.
	process.exit = () => {
		throw new Error('process.exit() is not allowed inside a make-synchronous function');
	};

	let isRunning = false;
	let outputBatchCount = 0;
	const pendingWrites = new Map();
	workerOutputPort.on('message', ({batchId}) => {
		const callback = pendingWrites.get(batchId);
		pendingWrites.delete(batchId);
		callback?.();
	});
	workerOutputPort.unref();

	// Keep Node's stream objects for its worker control messages. Wait for the caller's output stream only between calls.
	for (const streamName of ['stdout', 'stderr']) {
		const stream = process[streamName];
		stream._writev = (chunks, callback) => {
			// Structured cloning shares SharedArrayBuffer data and copies the entire backing buffer of a slice. Snapshot just the visible bytes before acknowledging the write.
			const outputChunks = chunks.map(({chunk, encoding}) => new Uint8Array(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk));

			const batchId = isRunning ? undefined : ++outputBatchCount;
			workerOutputPort.postMessage({streamName, chunks: outputChunks, batchId});
			if (batchId === undefined) {
				callback();
			} else {
				pendingWrites.set(batchId, callback);
			}
		};
	}

	syncBuiltinESMExports();

	let function_;

	installBackgroundErrorHandlers();

	// Use a dedicated channel in both directions, so the function can close Node's default parent port without interrupting calls.
	workerPort.on('message', async ({arguments_, semaphore, callId}) => {
		isRunning = true;
		try {
			// The caller is now blocked, so it cannot acknowledge writes that started between calls. Schedule the callbacks so a background throw cannot interrupt this request.
			for (const callback of pendingWrites.values()) {
				scheduleCallback(callback);
			}

			pendingWrites.clear();
			// Release the streams before the function can write and throw synchronously.
			await Promise.resolve();

			await sendResult(() => {
				// Compile on the first request so the call releases its semaphore even if compilation closes the port. Reuse the compiled function on later calls.
				function_ ??= compileFunction(source, evaluate);
				return function_(...arguments_);
			}, response => {
				workerPort.postMessage({callId, ...response});
			});
		} finally {
			isRunning = false;
			workerOutputPort.postMessage({callId});
			Atomics.store(semaphore, 0, 1);
			Atomics.notify(semaphore, 0, 1);
		}
	});
}

function makeSynchronous(function_) {
	let cache;

	function createWorker() {
		const {port1: mainThreadPort, port2: workerPort} = new MessageChannel();
		const {port1: mainThreadOutputPort, port2: workerOutputPort} = new MessageChannel();
		mainThreadPort.unref();

		// Compile the source at runtime, so invalid source throws instead of failing the worker module load, which would block the main thread forever.
		// The `eval` must stay in this generated module, so the function's dynamic `import()` resolves from the current working directory instead of from this package.
		const source = JSON.stringify(String(function_));
		const code = `
			import {setupWorker} from ${JSON.stringify(import.meta.url)};

			setupWorker(${source}, code => eval(code));
		`;

		const worker = new Worker(code, {
			eval: true,
			workerData: {workerPort, workerOutputPort},
			transferList: [workerPort, workerOutputPort],
		});
		worker.unref();
		forwardWorkerOutput(mainThreadOutputPort);

		// An unhandled error in the worker must not crash the main process.
		worker.on('error', reportBackgroundError);

		// A worker that ended must not be reused, as posting to it never releases the semaphore, which would block the main thread forever on the next call. A worker that ends during a call cannot be detected, as the blocked main thread cannot handle this event.
		worker.on('exit', () => {
			if (cache?.worker === worker) {
				cache = undefined;
			}
		});

		return {worker, mainThreadPort, mainThreadOutputPort};
	}

	let callCount = 0;

	return (...arguments_) => {
		cache ??= createWorker();
		const {worker, mainThreadPort, mainThreadOutputPort} = cache;
		// Each call needs its own semaphore, as argument getters can call this wrapper again while `postMessage` clones them.
		const semaphore = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
		// Tag the call, so a message the function posts on the result port itself cannot be mistaken for the result of this call or a later one.
		const callId = ++callCount;

		// A new semaphore starts unset, and notifications from other calls cannot release it.
		mainThreadPort.postMessage({arguments_, semaphore, callId});
		Atomics.wait(semaphore, 0, 0);

		const {callMessage: response} = receiveCallMessages(mainThreadPort, callId);

		// Collect through this call's marker, leaving later background output for the message listener.
		const {earlierMessages: output} = receiveCallMessages(mainThreadOutputPort, callId);

		try {
			if (response === undefined) {
				// The worker closed the port without sending a result. Discard it, so the next call starts a fresh worker.
				worker.terminate();
				cache = undefined;
				throw new Error('The make-synchronous worker stopped without returning a result. See the worker output above for details.');
			}

			return unwrapResult(response);
		} finally {
			// Replay once the result and worker state are settled, as a caller's stdout or stderr hook can call this wrapper again.
			for (const message of output) {
				writeWorkerOutput(message);
			}
		}
	};
}

// The generated worker module uses the named export to set itself up. The default export is always the wrapper, so a library that uses make-synchronous keeps working inside a make-synchronous function.
export {setupWorker};
export default makeSynchronous;
