'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { splashThemeFor } = require('../../main/splash-theme');

test('Christmas splash starts and ends at local midnight across the year boundary', () => {
  assert.equal(splashThemeFor(new Date(2026, 11, 17, 23, 59, 59, 999)), 'default');
  assert.equal(splashThemeFor(new Date(2026, 11, 18)), 'christmas');
  assert.equal(splashThemeFor(new Date(2026, 11, 31)), 'christmas');
  assert.equal(splashThemeFor(new Date(2027, 0, 1)), 'christmas');
  assert.equal(splashThemeFor(new Date(2027, 0, 7, 23, 59, 59, 999)), 'christmas');
  assert.equal(splashThemeFor(new Date(2027, 0, 8)), 'default');
});

test('the splash uses ordinary artwork outside the season and repeats every year', () => {
  assert.equal(splashThemeFor(new Date(2028, 5, 25)), 'default');
  assert.equal(splashThemeFor(new Date(2028, 11, 25)), 'christmas');
});
