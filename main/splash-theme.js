'use strict';

// Use the local calendar at launch, including both ends of the holiday season.
function splashThemeFor(date) {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const christmas = (month === 12 && day >= 18) || (month === 1 && day <= 7);
  return christmas ? 'christmas' : 'default';
}

module.exports = { splashThemeFor };
