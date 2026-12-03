const { validateQuantity } = require('./common.validator');

const validateFeedbackInput = (data) => {
  const errors = {};

  if (data.orderId) {
    if (
      typeof data.orderId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{2,99}$/.test(data.orderId.trim())
    ) {
      errors.orderId = 'Order ID must be a valid order identifier';
    }
  }

  const ratingErr = validateQuantity(data.rating, 'Rating', 1, 5);
  if (ratingErr) errors.rating = ratingErr;

  if (data.submissionKey !== undefined && (
    typeof data.submissionKey !== 'string' ||
    data.submissionKey.trim().length < 8 ||
    data.submissionKey.trim().length > 128 ||
    !/^[A-Za-z0-9._:-]+$/.test(data.submissionKey.trim())
  )) {
    errors.submissionKey = 'Submission key must be between 8 and 128 valid characters';
  }

  if (data.comment !== undefined) {
    if (typeof data.comment !== 'string') {
      errors.comment = 'Comment must be a string';
    } else if (data.comment.trim().length > 500) {
      errors.comment = 'Comment cannot exceed 500 characters';
    }
  }

  return { isValid: Object.keys(errors).length === 0, errors };
};

module.exports = {
  validateFeedbackInput,
};
