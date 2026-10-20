import {Buffer} from 'node:buffer';
import childProcess from 'node:child_process';
import v8 from 'node:v8';
import process from 'node:process';
import Subsume from 'subsume';

// Caps the child's stdout, which carries both the function's own output and the result.
const MAX_BUFFER_BYTES = 1024 * 1024 * 1024;

export default function makeSynchronous(function_) {
	return (...arguments_) => {
		// `structuredClone` rejects host objects such as `URL`, which `v8.serialize` would silently turn into empty objects. This matches the worker variant.
		const serializedArguments = v8.serialize(structuredClone(arguments_)).toString('base64');
		const subsume = new Subsume();
		// Compile the source at runtime, like the worker variant, so a method shorthand works and invalid source throws instead of failing the child module load.
		const functionSource = JSON.stringify(String(function_));

		const input = `
			import v8 from 'node:v8';
			import {inspect} from 'node:util';

			// The delimiters are random, so the function's own output cannot be mistaken for the result.
			const prefix = Buffer.from(${JSON.stringify(subsume.prefix)});
			const postfix = Buffer.from(${JSON.stringify(subsume.postfix)});

			// Gate through \`structuredClone\` so host objects are rejected, as in the parent. Its \`DOMException\` loses its message in \`v8.serialize\`, so rethrow it as a plain \`Error\`.
			const clone = value => {
				try {
					return structuredClone(value);
				} catch (error) {
					throw new Error(error?.message ?? String(error));
				}
			};

			// Write the result as raw bytes, so the function's binary output cannot corrupt it and the result is not inflated by encoding. Exit once it is flushed, so a handle left open by the function cannot hang the parent in \`spawnSync\`. Drain stderr first, so its pending output is not dropped.
			const send = value => {
				const payload = v8.serialize(clone(value));
				process.stdout.write(prefix);
				process.stdout.write(payload);
				process.stdout.write(postfix, () => {
					process.stderr.write('', () => {
						process.exit(0);
					});
				});
			};

			// A leftover rejection or throwing timer must not kill the child before the result is flushed. \`inspect\` never throws, which matters as a throw here escapes the \`uncaughtException\` handler and kills the child.
			const reportBackgroundError = error => {
				process.stderr.write(\`\${inspect(error)}\\n\`);
			};

			process.on('unhandledRejection', reportBackgroundError);
			process.on('uncaughtException', reportBackgroundError);

			const compile = source => {
				// The \`eval\` must stay in this module, so the function's dynamic \`import()\` resolves from the current working directory.
				// This exposes the internals above to a source string, which is why the parent rejects a second payload.
				try {
					return eval('(' + source + ')');
				} catch (error) {
					try {
						// A method shorthand such as "async foo() {}" is not a valid expression on its own.
						return Object.values(eval('({' + source + '})'))[0];
					} catch {
						// Neither form worked. Report the error from the expression attempt, as it points at the real problem.
						throw error;
					}
				}
			};

			try {
				const arguments_ = v8.deserialize(Buffer.from('${serializedArguments}', 'base64'));
				const result = await compile(${functionSource})(...arguments_);
				send({ok: true, result});
			} catch (error) {
				try {
					// Serialization flattens a custom error subclass to a plain \`Error\` and drops the name and message of some built-in errors (for example \`DOMException\`), so carry both explicitly.
					send({ok: false, error, errorName: error?.name, errorMessage: error?.message});
				} catch (sendError) {
					// The thrown value cannot be cloned (for example a symbol), so send the clone error instead.
					send({ok: false, error: sendError, errorName: sendError?.name, errorMessage: sendError?.message});
				}
			}
		`;

		const env = {...process.env, ELECTRON_RUN_AS_NODE: '1'};

		// Prevent debugger flags from the parent from forcing the child to open a debug port.
		env.NODE_OPTIONS &&= env.NODE_OPTIONS
			.split(/\s+/v)
			.filter(option => !/^--(?:inspect|debug)/v.test(option))
			.join(' ');

		// The default encoding is `buffer`, which keeps the function's output byte-accurate.
		const {error: subprocessError, status, signal, stdout, stderr} = childProcess.spawnSync(process.execPath, ['--input-type=module', '-'], {
			input,
			maxBuffer: MAX_BUFFER_BYTES,
			env,
		});

		if (subprocessError) {
			throw subprocessError;
		}

		// Find the payload by this call's delimiters instead of using subsume's parser, as the function's output could look like a delimiter and fail the parser. The delimiters are random, so a second payload can only mean the child sent twice.
		const prefix = Buffer.from(subsume.prefix);
		const postfix = Buffer.from(subsume.postfix);
		const payloadStart = stdout.indexOf(prefix);
		const payloadEnd = payloadStart === -1 ? -1 : stdout.indexOf(postfix, payloadStart + prefix.length);
		const hasPayload = payloadStart !== -1
			&& payloadEnd !== -1
			&& !stdout.includes(prefix, payloadEnd);

		// Replay the function's output, including anything written after the payload, so it is not dropped.
		const rest = hasPayload
			? Buffer.concat([stdout.subarray(0, payloadStart), stdout.subarray(payloadEnd + postfix.length)])
			: stdout;

		process.stdout.write(rest);
		process.stderr.write(stderr);

		if (!hasPayload) {
			// The child sent no result (it failed to start, crashed, or exited early) or sent more than one. Its stderr (replayed above) has the reason.
			throw new Error(`The subprocess failed to return a result (exit status: ${status}, signal: ${signal}). See the subprocess output above for details.`);
		}

		const payload = stdout.subarray(payloadStart + prefix.length, payloadEnd);
		const {ok, error, result, errorName, errorMessage} = v8.deserialize(payload);

		if (!ok) {
			// Restore the name and message that serialization dropped. Only assign when they differ, as an error can have a getter-only `name`.
			if (typeof errorName === 'string' && error instanceof Error && error.name !== errorName) {
				error.name = errorName;
			}

			if (typeof errorMessage === 'string' && error instanceof Error && error.message !== errorMessage) {
				error.message = errorMessage;
			}

			throw error;
		}

		return result;
	};
}
