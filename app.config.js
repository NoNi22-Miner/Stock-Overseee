// Extends app.json. Push notifications need Firebase's google-services.json (from the Firebase
// console); it is picked up automatically once it is added to the project root.
const fs = require('fs');
const path = require('path');

module.exports = ({ config }) => {
  let next = { ...config };
  const googleServices = path.join(__dirname, 'google-services.json');
  if (fs.existsSync(googleServices)) {
    next = {
      ...next,
      android: { ...next.android, googleServicesFile: './google-services.json' },
    };
  }
  const raw = (process.env.EXPO_BASE_URL || process.env.EXPO_PUBLIC_BASE_URL || '').trim();
  const clean = raw.replace(/^\/+|\/+$/g, '');
  if (clean) {
    next = {
      ...next,
      experiments: {
        ...(next.experiments || {}),
        baseUrl: `/${clean}`,
      },
    };
  }
  return next;
};
