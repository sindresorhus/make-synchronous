import childProcess from 'node:child_process';
import v8 from 'node:v8';
import process from 'node:process';
import {serialize, unwrapResult} from './shared.js';

// Caps the bytes collected from the child's output and result pipes.
const MAX_BUFFER_BYTES = 1024 * 1024 * 1024;
const RESULT_DESCRIPTOR = 3;
const FRAME_HEADER_BYTES = 4;
const sharedModuleUrl = new URL('shared.js', import.meta.url).href;

export default function makeSynchronous(function_) {
	return (...arguments_) => {
		const serializedArguments = serialize(arguments_).toString('base64');
		const functionSource = JSON.stringify(String(function_));

		const input = `
			import {writeFileSync} from 'node:fs';
			import v8 from 'node:v8';
			import {compileFunction, installBackgroundErrorHandlers, sendResult, serialize} from ${JSON.stringify(sharedModuleUrl)};

			const scheduleImmediate = setImmediate;
			const writeStdout = process.stdout.write.bind(process.stdout);
			const writeStderr = process.stderr.write.bind(process.stderr);

			// Use a dedicated pipe for the raw result so function output cannot interrupt it.
			const send = response => {
				const payload = serialize(response);
				const header = Buffer.alloc(${FRAME_HEADER_BYTES});
				header.writeUInt32LE(payload.length);
				writeFileSync(${RESULT_DESCRIPTOR}, header);
				writeFileSync(${RESULT_DESCRIPTOR}, payload);
			};

			installBackgroundErrorHandlers();

			await sendResult(() => {
				const arguments_ = v8.deserialize(Buffer.from('${serializedArguments}', 'base64'));
				// Keep \`eval\` here for imports relative to the working directory. The source can also call \`send\`, so the parent rejects a second frame.
				const function_ = compileFunction(${functionSource}, source => eval(source));
				return function_(...arguments_);
			}, send);

			// Let pending rejections reach the reporter and drain both streams before exiting. Exit even if the function left a handle open.
			scheduleImmediate(() => {
				writeStdout('', () => {
					writeStderr('', () => {
						process.exit(0);
					});
				});
			});
		`;

		const env = {...process.env, ELECTRON_RUN_AS_NODE: '1'};

		// Prevent debugger flags from the parent from forcing the child to open a debug port.
		env.NODE_OPTIONS &&= env.NODE_OPTIONS
			.split(/\s+/v)
			.filter(option => !/^--(?:inspect|debug)/v.test(option))
			.join(' ');

		// The default encoding is `buffer`, which keeps the function's output byte-accurate.
		const {error: subprocessError, status, signal, stdout, stderr, output} = childProcess.spawnSync(process.execPath, ['--input-type=module', '-'], {
			input,
			stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
			maxBuffer: MAX_BUFFER_BYTES,
			env,
		});

		if (subprocessError) {
			throw subprocessError;
		}

		// Replay the function's output, including anything written after the payload, so it is not dropped.
		process.stdout.write(stdout);
		process.stderr.write(stderr);

		// The size header lets us reject a missing, truncated, or duplicate frame.
		const frame = output[RESULT_DESCRIPTOR];
		if (frame.length <= FRAME_HEADER_BYTES || frame.readUInt32LE() !== frame.length - FRAME_HEADER_BYTES) {
			throw new Error(`The subprocess failed to return a result (exit status: ${status}, signal: ${signal}). See the subprocess output above for details.`);
		}

		const payload = frame.subarray(FRAME_HEADER_BYTES);
		return unwrapResult(v8.deserialize(payload));
	};
}
