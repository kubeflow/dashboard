import {RequestHandler} from 'express';
import {promises as fs} from 'fs';
import {resolve} from 'path';

export function dashboardPage(publicDir: string, settingsFile: string): RequestHandler {
  let template: string;
  return async (_, res, next) => {
    let theme = 'legacy';
    try {
      // Open by path on each navigation so ConfigMap volume updates take effect.
      const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
      if (settings && settings.theme === 'modern') theme = 'modern';
    } catch {
      // Missing or invalid settings use the default shell.
    }
    try {
      if (!template) template = await fs.readFile(resolve(publicDir, 'index.html'), 'utf8');
      res.set('Cache-Control', 'no-store').type('html')
          .send(template.replace('__DASHBOARD_THEME__', theme));
    } catch (error) {
      next(error);
    }
  };
}
