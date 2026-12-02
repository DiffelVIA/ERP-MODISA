const multer = require('multer');
const path = require('path');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname || '').toLowerCase();
    const mimeType = String(file.mimetype || '').toLowerCase();

    if (file.fieldname === 'ticketFile' || file.fieldname === 'pdfFile') {
      const esImagenOPdf = mimeType.startsWith('image/') ||
        mimeType === 'application/pdf' ||
        extension === '.pdf';

      if (esImagenOPdf) {
        return cb(null, true);
      }
      return cb(new Error('Formato no permitido para el comprobante. Solo se admiten imágenes o archivos PDF.'));
    }

    if (
      file.fieldname === 'photo_dashboard' ||
      file.fieldname === 'photo_exterior' ||
      file.fieldname === 'photo_exterior_rear'
    ) {
      const extensionesImagen = ['.jpg', '.jpeg', '.png', '.webp'];
      if (mimeType.startsWith('image/') && extensionesImagen.includes(extension)) {
        return cb(null, true);
      }
      return cb(new Error('Formato de fotografía no válido. Solo se permiten imágenes JPG, PNG o WEBP.'));
    }

    return cb(null, true);
  }
});

module.exports = upload;