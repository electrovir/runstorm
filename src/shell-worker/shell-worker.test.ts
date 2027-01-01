// cspell:words taskkill
import {assert, assertWrap, waitUntil} from '@augment-vir/assert';
import {DeferredPromise} from '@augment-vir/common';
import {currentOperatingSystem, OperatingSystem} from '@augment-vir/node';
import {describe, it} from '@augment-vir/test';
import {execFileSync} from 'node:child_process';
import {constants} from 'node:os';
import {resolve} from 'node:path';
import {isProcessRunning} from '../child-process-watchdog/process-tree.js';
import {ShellWorker} from './shell-worker.js';

const isWindows = currentOperatingSystem === OperatingSystem.Windows;

/**
 * Checks for a live member of a POSIX process group. Zombies don't count: a killed command stays
 * one until Node reaps it, and nothing does once the worker thread that spawned it is gone.
 */
function isProcessGroupAlive(processGroupId: number) {
    return execFileSync('/bin/ps', [
        '-A',
        '-o',
        'pgid=,stat=',
    ])
        .toString()
        .split('\n')
        .some((line) => {
            const [
                groupId,
                state,
            ] = line.trim().split(/\s+/);
            return Number(groupId) === processGroupId && !state?.startsWith('Z');
        });
}

/** Prints the shell's working directory as a native path; Git Bash's `pwd` prints POSIX-style ones. */
const printCwdCommand = 'node -p "process.cwd()"';

describe(ShellWorker.name, () => {
    it('completes a worker', async () => {
        assert.deepEquals(await ShellWorker.completeWorker('echo "hi"; echo "hi" >&2;'), {
            exitCode: 0,
            stderr: 'hi\n',
            stdout: 'hi\n',
            errors: [],
        });
    });
    /** Windows has no signals: Git Bash's emulated `kill -TERM $$` exits with code 3840 instead. */
    (isWindows ? it.skip : it)('preserves signal exit codes', async () => {
        /**
         * A signal-killed child reports a `null` exit code, which must not be flattened to the `0`
         * that means success. RunStorm signals commands itself, so that would report every
         * terminated command as having passed.
         */
        assert.strictEquals(
            (await ShellWorker.completeWorker('kill -TERM $$')).exitCode,
            128 + constants.signals.SIGTERM,
        );
    });
    it('hooks up to the console', async () => {
        assert.deepEquals(
            await ShellWorker.completeWorker('echo "hi"; echo "hi" >&2;', {
                hookUpToConsole: true,
            }),
            {
                exitCode: 0,
                stderr: 'hi\n',
                stdout: 'hi\n',
                errors: [],
            },
        );
    });
    it('combines env', async () => {
        process.env.VALUE_1 = 'one';

        assert.deepEquals(
            await ShellWorker.completeWorker('echo $VALUE_1; echo $VALUE_2', {
                env: {
                    VALUE_2: 'two',
                },
            }),
            {
                exitCode: 0,
                stderr: '',
                stdout: 'one\ntwo\n',
                errors: [],
            },
        );
    });
    it('reads stderr', async () => {
        process.env.VALUE_1 = 'one';

        assert.deepEquals(await ShellWorker.completeWorker('echo "ERROR" >&2'), {
            exitCode: 0,
            stderr: 'ERROR\n',
            stdout: '',
            errors: [],
        });
    });
    it('preserves nonzero exit codes', async () => {
        assert.deepEquals(await ShellWorker.completeWorker('exit 1'), {
            exitCode: 1,
            stderr: '',
            stdout: '',
            errors: [],
        });
    });
    it('keeps alive', async () => {
        const worker = await ShellWorker.startWorker('sleep 1; echo "test"', {
            keepAlive: true,
        });

        try {
            assert.deepEquals(await worker.waitForExit(), {
                errors: [],
                exitCode: 0,
                stderr: '',
                stdout: 'test\n',
            });

            // eslint-disable-next-line @typescript-eslint/no-deprecated
            worker.postMessage({
                // @ts-expect-error: wrong message type
                // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
                type: 'wrong',
            });

            await waitUntil.isLengthExactly(1, () => worker.errors);
        } finally {
            await worker.destroy();
            await worker.destroy();
        }
    });
    it('exits waitForExit when it has already exited', async () => {
        const worker = await ShellWorker.startWorker('echo "test"');

        await worker.waitForExit();
        assert.deepEquals(await worker.waitForExit(), {
            exitCode: 0,
            stderr: '',
            stdout: 'test\n',
            errors: [],
        });
    });
    it('waitForExit waits for exit', async () => {
        const worker = ShellWorker.createWorker('echo "test"');

        const exitPromise = worker.waitForExit();

        await worker.startExecution();
        await worker.startExecution();
        assert.deepEquals(await exitPromise, {
            exitCode: 0,
            stderr: '',
            stdout: 'test\n',
            errors: [],
        });
    });
    it('runs in different directory', async () => {
        const cwd = resolve(process.cwd(), '..');

        assert.deepEquals(await ShellWorker.completeWorker(printCwdCommand), {
            exitCode: 0,
            stderr: '',
            stdout: process.cwd() + '\n',
            errors: [],
        });
        assert.deepEquals(
            await ShellWorker.completeWorker(printCwdCommand, {
                cwd,
            }),
            {
                exitCode: 0,
                stderr: '',
                stdout: cwd + '\n',
                errors: [],
            },
        );
    });
    it('starts a worker', async () => {
        const deferredPromise = new DeferredPromise<number>();

        await ShellWorker.startWorker('echo "hi"; echo "hi";', {
            listeners: {
                WorkerExitEvent(event) {
                    deferredPromise.resolve(event.detail.exitCode);
                },
                WorkerStderrEvent: [],
            },
        });

        assert.strictEquals(await deferredPromise.promise, 0);
    });
    it('reports when a child process exits', async () => {
        const childProcessStarted = new DeferredPromise<number>();
        const childProcessExited = new DeferredPromise<number>();

        const worker = await ShellWorker.startWorker('echo "hi"', {
            onChildProcessStarted(childProcessId) {
                childProcessStarted.resolve(childProcessId);
            },
            onChildProcessExited(childProcessId) {
                childProcessExited.resolve(childProcessId);
            },
        });

        await worker.waitForExit();
        assert.strictEquals(await childProcessExited.promise, await childProcessStarted.promise);
    });
    it('ignores empty and undefined listeners', async () => {
        assert.strictEquals(
            (
                await ShellWorker.completeWorker('echo "hi"; echo "hi";', {
                    listeners: {
                        WorkerExitEvent: undefined,
                        WorkerStderrEvent: [],
                    },
                })
            ).exitCode,
            0,
        );
    });
    it('can terminate early', async () => {
        const deferredExitCode = new DeferredPromise<number>();

        const worker = await ShellWorker.startWorker('sleep 60000;', {
            listeners: {
                WorkerExitEvent(event) {
                    deferredExitCode.resolve(event.detail.exitCode);
                },
            },
        });

        await worker.destroy();

        assert.notStrictEquals(await deferredExitCode.promise, 0);
    });
    it('stops starting when the worker exits before starting', async () => {
        const worker = ShellWorker.createWorker('echo "test"', {
            /** A module with no message listener, so the thread exits without acknowledging start. */
            workerFilePath: resolve(import.meta.dirname, 'worker-data.ts'),
        });
        await worker.startExecution();

        assert.isFalse(worker.hasStarted);
    });
    it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
        /**
         * A Node child that traps SIGTERM and prints `ready` once the handler is installed. This is
         * the deterministic way to verify the SIGKILL fallback fires — `bash`'s `trap '' TERM` only
         * protects bash itself, and `sleep` doesn't trap SIGTERM at all, so neither survives the
         * SIGTERM round to exercise the fallback.
         */
        const command = [
            'node -e "',
            "process.on('SIGTERM', () => {});",
            "console.log('ready');",
            'setInterval(() => {}, 1_000);',
            '"',
        ].join(' ');

        const worker = await ShellWorker.startWorker(command, {
            destroyForceKillDelayMs: 100,
        });

        /** Wait for the SIGTERM trap to be installed before we send any signal. */
        await waitUntil.isTrue(() => worker.stdout.some((chunk) => chunk.includes('ready')));
        const childPid = assertWrap.isDefined(worker.childPid);

        await worker.destroy();

        /**
         * `destroy()` returns as soon as the worker thread terminates, but the orphaned shell child
         * may still be in its SIGTERM grace period, so wait past the configured force-kill delay.
         * Windows has no process groups; `taskkill /T /F` takes the whole tree down with the root.
         */
        await waitUntil.isFalse(
            () => (isWindows ? isProcessRunning(childPid) : isProcessGroupAlive(childPid)),
            {
                interval: {
                    milliseconds: 100,
                },
                timeout: {
                    seconds: 5,
                },
            },
        );
    });
});
