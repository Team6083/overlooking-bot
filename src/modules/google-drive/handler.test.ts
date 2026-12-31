import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractDriveLinks } from './handler';

const ids = (text: string) => extractDriveLinks(text).map(l => l.id);

const form = 'https://docs.google.com/forms/d/e/1FAIpQLSexample_-x/viewform?usp=dialog';
const published = [
    'https://docs.google.com/document/d/e/2PACX-1vExample/pub',
    'https://docs.google.com/spreadsheets/d/e/2PACX-1vExample/pubhtml',
    'https://docs.google.com/presentation/d/e/2PACX-1vExample/pub?start=false',
];
const edit = 'https://docs.google.com/forms/d/1AbC_d-9/edit';

test('forms responder links are skipped', () => {
    assert.deepEqual(extractDriveLinks(form), []);
});

test('publish to web links are skipped', () => {
    for (const url of published) assert.deepEqual(extractDriveLinks(url), [], url);
});

test('/d/e with no published ID is skipped', () => {
    const base = 'https://docs.google.com/forms/d/e';
    for (const url of [base, `${base}/`, `${base}?usp=dialog`, `<${base}>`, `<${base}|form>`]) {
        assert.deepEqual(extractDriveLinks(url), [], url);
    }
});

test('normal edit links are captured', () => {
    for (const kind of ['document', 'spreadsheets', 'presentation', 'forms', 'drawings']) {
        const url = `https://docs.google.com/${kind}/d/1AbC_d-9`;
        assert.deepEqual(extractDriveLinks(`${url}/edit`), [{ id: '1AbC_d-9', url }]);
    }
});

test('file IDs starting with e are captured whole', () => {
    for (const id of ['eAbC123', 'e-abc', 'e_abc', 'e1', 'ee']) {
        assert.deepEqual(ids(`https://docs.google.com/document/d/${id}/edit`), [id]);
        assert.deepEqual(ids(`https://docs.google.com/document/d/${id}`), [id]);
    }
});

test('a normal link is kept next to a published one, in either order', () => {
    assert.deepEqual(ids(`${form} ${edit}`), ['1AbC_d-9']);
    assert.deepEqual(ids(`${edit} ${form}`), ['1AbC_d-9']);
});

test('several published links in one message are all skipped', () => {
    assert.deepEqual(ids([form, ...published].join('\n')), []);
});

test('Slack link formatting', () => {
    assert.deepEqual(ids(`<${form}|form> <${published[0]}>`), []);
    assert.deepEqual(ids(`<${edit}|form> <https://docs.google.com/document/d/eXyz>`), ['1AbC_d-9', 'eXyz']);
});
