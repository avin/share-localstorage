export const $ = (id) => document.getElementById(id);

export async function call(type, payload = {}) {
  const { result, error } = await chrome.runtime.sendMessage({ type, ...payload });
  if (error) throw new Error(error);
  return result;
}

// Disables the button while the action runs and shows any error next to it.
export function onClick(button, output, action) {
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    button.disabled = true;
    output.className = 'note';
    output.textContent = '';
    try {
      await action();
    } catch (error) {
      output.className = 'note error';
      output.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
