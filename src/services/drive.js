const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { drive } = require('../config/google');

async function subirArchivoADrive(fileObject, idCarpetaDrive, nombrePersonalizado = null) {
  try {
    if (!fileObject) {
      throw new Error('No se recibió ningún archivo para subir a Google Drive.');
    }

    const mimeType = fileObject.mimetype || 'application/octet-stream';
    let extensionPorDefecto = '.pdf';
    if (mimeType === 'image/jpeg') extensionPorDefecto = '.jpg';
    else if (mimeType === 'image/png') extensionPorDefecto = '.png';
    else if (mimeType === 'image/webp') extensionPorDefecto = '.webp';

    const extension = path.extname(fileObject.originalname || '') || extensionPorDefecto;
    const nombreFinal = nombrePersonalizado
      ? (nombrePersonalizado.endsWith(extension) ? nombrePersonalizado : `${nombrePersonalizado}${extension}`)
      : `${Date.now()}${extension}`;

    const fileMetadata = {
      name: nombreFinal,
      parents: [idCarpetaDrive]
    };

    let bodyStream;
    if (fileObject.buffer) {
      bodyStream = Readable.from(fileObject.buffer);
    } else if (fileObject.path && fs.existsSync(fileObject.path)) {
      bodyStream = fs.createReadStream(fileObject.path);
    } else {
      throw new Error('El archivo recibido no contiene un buffer válido ni una ruta en disco.');
    }

    const media = {
      mimeType,
      body: bodyStream
    };

    const response = await drive.files.create({
      requestBody: fileMetadata,
      media,
      supportsAllDrives: true,
      supportsTeamDrives: true,
      fields: 'id, webViewLink'
    });

    if (fileObject && fileObject.path && fs.existsSync(fileObject.path)) {
      fs.unlinkSync(fileObject.path);
    }

    return response.data.webViewLink;
  } catch (error) {
    console.error('❌ Error interno en la subida a Google Drive API:', error);

    if (fileObject && fileObject.path && fs.existsSync(fileObject.path)) {
      try {
        fs.unlinkSync(fileObject.path);
      } catch (e) {}
    }
    throw error;
  }
}

module.exports = { subirArchivoADrive };