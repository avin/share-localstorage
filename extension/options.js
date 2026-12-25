import { getSettings } from './api.js';
import { $, call, onClick } from './ui.js';

const settings = await getSettings();
$('server').value = settings.server;
$('token').value = settings.token;

onClick($('save'), $('message'), async () => {
  const stores = await call('saveSettings', { server: $('server').value, token: $('token').value });
  $('message').className = 'note ok';
  $('message').textContent = `Saved. Stores on the server: ${stores}.`;
});
