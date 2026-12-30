'use strict';

const { Worker, workerData, parentPort, isMainThread } = require('worker_threads');
const fs = require('fs');

function convert(job) {
    const XLSX = require(job.library);
    let book;
    if (job.ext === '.csv') {
        const csv = job.path ? fs.readFileSync(job.path, 'utf8') : Buffer.from(job.bytes).toString('utf8');
        book = XLSX.read(csv.replace(/^\uFEFF/, ''), { type: 'string' });
    } else {
        book = job.path ? XLSX.readFile(job.path) : XLSX.read(Buffer.from(job.bytes), { type: 'buffer' });
    }
    return book.SheetNames.map(function (name) {
        const heading = book.SheetNames.length > 1 ? '#### Sheet: ' + name + '\n\n' : '';
        return heading + XLSX.utils.sheet_to_csv(book.Sheets[name]);
    }).join('\n\n');
}

if (!isMainThread && workerData && workerData.kind === 'parse-sheet') {
    parentPort.postMessage(convert(workerData));
} else {
    const queue = [];
    let active = 0;

    function pump() {
        while (active < 2 && queue.length) {
            const task = queue.shift();
            let worker;
            try {
                worker = new Worker(__filename, { workerData: task.job });
            } catch (e) {
                task.reject(e);
                continue;
            }
            active++;
            const timer = setTimeout(function () {
                task.reject(new Error('Spreadsheet parsing timed out'));
                worker.terminate().catch(function () {});
            }, 60000);
            let answered = false;
            worker.once('message', function (text) {
                answered = true;
                task.resolve(text);
            });
            worker.once('error', function (error) {
                answered = true;
                task.reject(error);
            });
            worker.once('exit', function (code) {
                clearTimeout(timer);
                active--;
                if (!answered) task.reject(new Error('Spreadsheet worker exited without output (' + code + ')'));
                pump();
            });
        }
    }

    module.exports = function parseSheet(ext, path, bytes) {
        return new Promise(function (resolve, reject) {
            if (queue.length >= 8) return reject(new Error('Spreadsheet queue full'));
            const job = { kind: 'parse-sheet', library: require.resolve('@wwek/xlsx'), ext, path, bytes };
            queue.push({ job, resolve, reject });
            pump();
        });
    };
}
