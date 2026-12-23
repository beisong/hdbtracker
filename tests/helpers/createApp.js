'use strict';
// IMPORTANT: DB_PATH must be set before requiring server/index.js
// because it opens the database at module load time.
// This is guaranteed by the globalSetup + test.env in vitest.config.js
const { app } = require('../../server/index.js');
const supertest = require('supertest');

// Bind to 127.0.0.1 ourselves: given the bare app, supertest listens on all addresses but connects to
// 127.0.0.1, where another local app may already hold the same port (random 404s and timeouts).
module.exports = supertest(app.listen(0, '127.0.0.1'));
