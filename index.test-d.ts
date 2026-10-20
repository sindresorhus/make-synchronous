import {expectType} from 'tsd';
import makeSynchronous, {type AnyAsyncFunction, type ReplaceReturnType} from './index.js';

const fromFunction = makeSynchronous(async (number: number) => number * 2);

expectType<number>(fromFunction(2));

const fromString = makeSynchronous<(number: number) => Promise<'lie'>>('async (number) => number * 2');
expectType<'lie'>(fromString(1));

const asynchronousFunction: AnyAsyncFunction = async () => 42;

expectType<ReplaceReturnType<() => Promise<number>, number>>(() => 42);
expectType<AnyAsyncFunction>(asynchronousFunction);

type BufferLike = Uint8Array<ArrayBuffer> & {readByte(offset: number): number};
declare const createBuffer: () => Promise<BufferLike>;
declare const createOptionalBuffer: (hasBuffer: boolean) => Promise<BufferLike | undefined>;
declare const createSharedView: () => Promise<Uint8Array<SharedArrayBuffer>>;

expectType<Uint8Array<ArrayBuffer>>(makeSynchronous(createBuffer)());
expectType<Uint8Array<ArrayBuffer> | undefined>(makeSynchronous(createOptionalBuffer)(true));
expectType<Uint8Array<ArrayBuffer | SharedArrayBuffer>>(makeSynchronous(createSharedView)());
