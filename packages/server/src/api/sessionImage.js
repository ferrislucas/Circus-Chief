import { readFileSync } from 'fs';
import { extname } from 'path';
import { resolveInsideWorktree } from '../services/worktreeFiles.js';

const IMAGE_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

function sendDenied(res) {
  res.status(403).json({ error: 'Access denied: path outside working directory' });
}

export async function sendSessionImage(req, res) {
  const filePath = req.query.path;
  if (!filePath) {
    res.status(400).json({ error: 'path query parameter is required' });
    return;
  }

  let resolved;
  try {
    resolved = await resolveInsideWorktree(req.workingDirectory, String(filePath));
  } catch (error) {
    if (error.status === 404) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    sendDenied(res);
    return;
  }

  if (!resolved.exists) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  const mimeType = IMAGE_MIME_TYPES[extname(resolved.absolute).toLowerCase()];
  if (!mimeType) {
    res.status(400).json({ error: 'Only image files are supported' });
    return;
  }

  try {
    const fileBuffer = readFileSync(resolved.absolute);
    res.json({
      data: fileBuffer.toString('base64'),
      mimeType,
      filename: filePath,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
}
