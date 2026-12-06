require('./isolateEnv'); // must run before the app (and kvClient) load

const createApp = require('../src/app');

module.exports = createApp();
