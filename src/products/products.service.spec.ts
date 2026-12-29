import { Test, TestingModule } from '@nestjs/testing';
import { ProductsService } from './products.service';
import { PrismaService } from '../prisma/prisma.service';
import { ImageProcessorClient } from './image-processor.client';
import { UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { NotFoundError } from '../common/exceptions';
import { Badge, ProductCondition } from '@prisma/client';

describe('ProductsService', () => {
  let service: ProductsService;
  let prismaService: PrismaService;

  const mockProduct = {
    id: 1,
    name: 'Test Product',
    description: 'Test Description',
    color: 'Blue',
    images: ['image1.jpg'],
    brand: 'Test Brand',
    price: 1000,
    productCategoryId: 1,
    badges: [Badge.BEST_SELLER],
    interests: ['tech'],
    condition: ProductCondition.NEW,
    conditionDescription: 'Brand new',
    isActive: true,
    isExchangeable: false,
    sellerId: 'seller-123',
    viewCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    productCategory: {
      id: 1,
      name: 'Electronics',
      departmentCategoryId: 1,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  };

  const mockPrismaService = {
    $queryRaw: jest.fn(),
    product: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
    productCategory: {
      findMany: jest.fn(),
    },
    departmentCategory: {
      findMany: jest.fn(),
    },
  };

  const mockImageProcessor = {
    deleteMany: jest.fn().mockResolvedValue(0),
    delete: jest.fn().mockResolvedValue(true),
    isConfigured: true,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: ImageProcessorClient,
          useValue: mockImageProcessor,
        },
      ],
    }).compile();

    service = module.get<ProductsService>(ProductsService);
    prismaService = module.get<PrismaService>(PrismaService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findProductById', () => {
    it('should return a product by id', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);

      const result = await service.findProductById(1);

      expect(result).toEqual(mockProduct);
      expect(prismaService.product.findUnique).toHaveBeenCalledWith({
        where: { id: 1 },
        include: {
          productCategory: {
            include: {
              productCategoryTranslation: true,
              departmentCategory: {
                include: {
                  departmentCategoryTranslation: true,
                  department: {
                    include: {
                      translations: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
    });

    it('should return null, not throw, when the row is gone (MKT-3)', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(null);

      await expect(service.findProductById(999)).resolves.toBeNull();
    });
  });

  describe('getProducts', () => {
    it('should return paginated products', async () => {
      const products = [mockProduct];
      mockPrismaService.product.findMany.mockResolvedValue(products);
      mockPrismaService.product.count.mockResolvedValue(1);

      const result = await service.getProducts({ page: 1, pageSize: 10 });

      expect(result).toEqual({
        nodes: products,
        pageInfo: {
          currentPage: 1,
          totalPages: 1,
          totalCount: 1,
          hasNextPage: false,
          hasPreviousPage: false,
          pageSize: 10,
          startCursor: null,
          endCursor: null,
        },
      });
    });

    it('should apply filters correctly', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);
      mockPrismaService.product.count.mockResolvedValue(0);

      const filter = {
        name: 'Test',
        minPrice: 100,
        maxPrice: 500,
        condition: ProductCondition.NEW,
      };

      await service.getProducts({ page: 1, pageSize: 10, filter });

      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            name: { contains: 'Test', mode: 'insensitive' },
            // Both bounds, not just the max: this assertion used to expect
            // `{ lte: 500 }` and so locked in the bug where a min+max range
            // silently dropped its lower bound.
            price: { gte: 100, lte: 500 },
            condition: ProductCondition.NEW,
          }),
        }),
      );
    });

    it('should keep only sellers located in the given counties', async () => {
      mockPrismaService.$queryRaw.mockResolvedValue([
        { sellerId: 'near-1' },
        { sellerId: 'near-2' },
      ]);
      mockPrismaService.product.findMany.mockResolvedValue([]);
      mockPrismaService.product.count.mockResolvedValue(0);

      await service.getProducts({
        page: 1,
        pageSize: 10,
        filter: { countyIds: [10, 11] },
        excludeSellerId: 'me',
      });

      expect(mockPrismaService.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            sellerId: { not: 'me', in: ['near-1', 'near-2'] },
          }),
        }),
      );
    });

    it('should match nothing for an empty county list, without querying sellers', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);
      mockPrismaService.product.count.mockResolvedValue(0);

      await service.getProducts({
        page: 1,
        pageSize: 10,
        filter: { countyIds: [] },
      });

      expect(mockPrismaService.$queryRaw).not.toHaveBeenCalled();
      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ sellerId: { in: [] } }),
        }),
      );
    });

    it('should apply a lone price bound', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);
      mockPrismaService.product.count.mockResolvedValue(0);

      await service.getProducts({
        page: 1,
        pageSize: 10,
        filter: { minPrice: 100 },
      });

      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ price: { gte: 100 } }),
        }),
      );
    });

    it('should apply sorting correctly', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);
      mockPrismaService.product.count.mockResolvedValue(0);

      const sort = { field: 'price', order: 'asc' as const };

      await service.getProducts({ page: 1, pageSize: 10, sort });

      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ price: 'asc' }, { id: 'desc' }],
        }),
      );
    });
  });

  describe('getProductsBySeller', () => {
    it('should return products for a specific seller', async () => {
      const products = [mockProduct];
      mockPrismaService.product.findMany.mockResolvedValue(products);
      mockPrismaService.product.count.mockResolvedValue(1);

      const result = await service.getProductsBySeller({
        sellerId: 'seller-123',
        page: 1,
        pageSize: 10,
      });

      expect(result.nodes).toEqual(products);
      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            sellerId: 'seller-123',
          }),
        }),
      );
    });
  });

  describe('getProductsByCategory', () => {
    it('should return products for a specific category', async () => {
      const products = [mockProduct];
      mockPrismaService.product.findMany.mockResolvedValue(products);
      mockPrismaService.product.count.mockResolvedValue(1);

      const result = await service.getProductsByCategory({
        productCategoryId: 1,
        page: 1,
        pageSize: 10,
      });

      expect(result.nodes).toEqual(products);
      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            productCategoryId: 1,
          }),
        }),
      );
    });
  });

  describe('getProductsByDepartmentCategory', () => {
    it('should return products from all categories under department category', async () => {
      const productCategories = [{ id: 1 }, { id: 2 }];
      mockPrismaService.productCategory.findMany.mockResolvedValue(
        productCategories,
      );
      mockPrismaService.product.findMany.mockResolvedValue([mockProduct]);
      mockPrismaService.product.count.mockResolvedValue(1);

      await service.getProductsByDepartmentCategory({
        departmentCategoryId: 1,
        page: 1,
        pageSize: 10,
      });

      expect(prismaService.productCategory.findMany).toHaveBeenCalledWith({
        where: {
          departmentCategoryId: 1,
          isActive: true,
        },
        select: { id: true },
      });

      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            productCategoryId: { in: [1, 2] },
          }),
        }),
      );
    });

    it('should return empty result when no categories found', async () => {
      mockPrismaService.productCategory.findMany.mockResolvedValue([]);

      const result = await service.getProductsByDepartmentCategory({
        departmentCategoryId: 1,
        page: 1,
        pageSize: 10,
      });

      expect(result.nodes).toEqual([]);
      expect(result.pageInfo.totalCount).toBe(0);
    });
  });

  describe('getProductsByDepartment', () => {
    it('should return products from all categories under department', async () => {
      const departmentCategories = [{ id: 1 }, { id: 2 }];
      const productCategories = [{ id: 1 }, { id: 2 }, { id: 3 }];

      mockPrismaService.departmentCategory.findMany.mockResolvedValue(
        departmentCategories,
      );
      mockPrismaService.productCategory.findMany.mockResolvedValue(
        productCategories,
      );
      mockPrismaService.product.findMany.mockResolvedValue([mockProduct]);
      mockPrismaService.product.count.mockResolvedValue(1);

      await service.getProductsByDepartment({
        departmentId: 1,
        page: 1,
        pageSize: 10,
      });

      expect(prismaService.departmentCategory.findMany).toHaveBeenCalled();
      expect(prismaService.productCategory.findMany).toHaveBeenCalled();
    });
  });

  describe('getExchangeableProducts', () => {
    it('should return only exchangeable products', async () => {
      const exchangeableProduct = { ...mockProduct, isExchangeable: true };
      mockPrismaService.product.findMany.mockResolvedValue([
        exchangeableProduct,
      ]);
      mockPrismaService.product.count.mockResolvedValue(1);

      await service.getExchangeableProducts({ page: 1, pageSize: 10 });

      expect(prismaService.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isExchangeable: true,
          }),
        }),
      );
    });
  });

  describe('addProduct', () => {
    it('should create a new product', async () => {
      const input = {
        name: 'New Product',
        description: 'Description',
        images: ['image.jpg'],
        brand: 'Brand',
        price: 500,
        productCategoryId: 1,
        condition: ProductCondition.NEW,
        badges: [],
        interests: [],
      };

      mockPrismaService.$queryRaw.mockResolvedValue([{ sellerType: 'PERSON' }]);
      mockPrismaService.product.create.mockResolvedValue(mockProduct);

      const result = await service.addProduct({
        input,
        sellerId: 'seller-123',
      });

      expect(result).toEqual(mockProduct);
      expect(prismaService.product.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          ...input,
          sellerId: 'seller-123',
        }),
        include: { productCategory: true },
      });
    });

    it('should throw UnauthorizedException when sellerId is missing', async () => {
      const input = {
        name: 'New Product',
        description: 'Description',
        images: ['image.jpg'],
        brand: 'Brand',
        price: 500,
        productCategoryId: 1,
        condition: ProductCondition.NEW,
      };

      await expect(
        service.addProduct({ input, sellerId: undefined }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it.each(['STARTUP', 'COMPANY'])(
      'refuses a %s account: businesses sell from their store or as services',
      async (sellerType) => {
        mockPrismaService.$queryRaw.mockResolvedValue([{ sellerType }]);

        await expect(
          service.addProduct({
            input: {
              name: 'Guitarra',
              description: 'Usada',
              images: [],
              brand: 'Marca',
              price: 1000,
              productCategoryId: 1,
              condition: ProductCondition.GOOD,
            },
            sellerId: 'business-1',
          }),
        ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
        expect(mockPrismaService.product.create).not.toHaveBeenCalled();
      },
    );
  });

  describe('updateProduct', () => {
    it('should update an existing product', async () => {
      const input = {
        id: 1,
        name: 'Updated Product',
        price: 1500,
      };

      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.product.update.mockResolvedValue({
        ...mockProduct,
        ...input,
      });

      const result = await service.updateProduct({
        input,
        sellerId: 'seller-123',
      });

      expect(result.name).toBe('Updated Product');
      expect(prismaService.product.update).toHaveBeenCalled();
    });

    it('should answer NOT_FOUND when product not found', async () => {
      const input = { id: 999, name: 'Updated' };
      mockPrismaService.product.findUnique.mockResolvedValue(null);

      await expect(
        service.updateProduct({ input, sellerId: 'seller-123' }),
      ).rejects.toThrow(NotFoundError);
    });

    it('should throw ForbiddenException when seller does not own product', async () => {
      const input = { id: 1, name: 'Updated' };
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);

      await expect(
        service.updateProduct({ input, sellerId: 'wrong-seller' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject an admin without MANAGE_PRODUCTS on another seller's listing", async () => {
      const input = { id: 1, name: 'Updated' };
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.$queryRaw.mockResolvedValue([
        {
          adminType: 'BUSINESS',
          role: 'ADMIN',
          permissions: ['MANAGE_PRODUCTS'],
          isActive: true,
        },
      ]);

      await expect(
        service.updateProduct({ input, adminId: 'admin-1' }),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(mockPrismaService.product.update).not.toHaveBeenCalled();
    });

    it("should let a platform admin with MANAGE_PRODUCTS update another seller's listing", async () => {
      const input = { id: 1, name: 'Updated' };
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.product.update.mockResolvedValue({
        ...mockProduct,
        ...input,
      });
      mockPrismaService.$queryRaw.mockResolvedValue([
        {
          adminType: 'PLATFORM',
          role: 'MODERATOR',
          permissions: ['MANAGE_PRODUCTS'],
          isActive: true,
        },
      ]);

      const result = await service.updateProduct({ input, adminId: 'admin-1' });

      expect(result.name).toBe('Updated');
      expect(mockPrismaService.$queryRaw).toHaveBeenCalled();
    });

    it('should not look up the admin when the owner updates', async () => {
      const input = { id: 1, name: 'Updated' };
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.product.update.mockResolvedValue({
        ...mockProduct,
        ...input,
      });

      await service.updateProduct({
        input,
        sellerId: 'seller-123',
        adminId: 'admin-1',
      });

      expect(mockPrismaService.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('deleteProduct', () => {
    it('should soft delete a product, keeping its row, and return its id (MKT-3)', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.product.update.mockResolvedValue(mockProduct);

      const result = await service.deleteProduct({
        id: 1,
        sellerId: 'seller-123',
      });

      expect(result).toBe(1);
      expect(mockPrismaService.product.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { deletedAt: expect.any(Date), isActive: false },
      });
      // A row delete left P2P deals pointing at nothing.
      expect(mockPrismaService.product.delete).not.toHaveBeenCalled();
    });

    it('should answer NotFound for a product already deleted', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue({
        ...mockProduct,
        deletedAt: new Date(),
      });

      // NOT_FOUND, not Nest's NotFoundException: the Apollo driver turns a
      // 404 into INTERNAL_SERVER_ERROR, which the gateway hides and alerts on.
      await expect(
        service.deleteProduct({ id: 1, sellerId: 'seller-123' }),
      ).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
      expect(mockPrismaService.product.update).not.toHaveBeenCalled();
    });

    it('should answer NOT_FOUND when product not found', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(null);

      await expect(
        service.deleteProduct({ id: 999, sellerId: 'seller-123' }),
      ).rejects.toThrow(NotFoundError);
      expect(mockPrismaService.product.update).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException without a seller', async () => {
      await expect(service.deleteProduct({ id: 1 })).rejects.toThrow(
        UnauthorizedException,
      );
      expect(mockPrismaService.product.findUnique).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException when seller does not own product', async () => {
      // Admins delete through deleteProductByAdmin — this resolver is
      // seller-only, so a non-owner is always rejected.
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);

      await expect(
        service.deleteProduct({ id: 1, sellerId: 'wrong-seller' }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPrismaService.product.update).not.toHaveBeenCalled();
    });
  });

  describe('toggleProductActive', () => {
    it('should toggle product active status', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.product.update.mockResolvedValue({
        ...mockProduct,
        isActive: false,
      });

      const result = await service.toggleProductActive({
        id: 1,
        sellerId: 'seller-123',
      });

      expect(result.isActive).toBe(false);
    });

    it('should throw ForbiddenException when seller does not own product', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);

      await expect(
        service.toggleProductActive({ id: 1, sellerId: 'wrong-seller' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should reject an inactive admin toggling another seller listing', async () => {
      mockPrismaService.product.findUnique.mockResolvedValue(mockProduct);
      mockPrismaService.$queryRaw.mockResolvedValue([
        {
          adminType: 'PLATFORM',
          role: 'SUPER_ADMIN',
          permissions: [],
          isActive: false,
        },
      ]);

      await expect(
        service.toggleProductActive({ id: 1, adminId: 'admin-1' }),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(mockPrismaService.product.update).not.toHaveBeenCalled();
    });
  });
  describe('purgeSoldProducts', () => {
    it('frees the stored images and clears the keys', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([
        { id: 1, images: ['products/1/a.webp', 'products/1/b.webp'] },
        { id: 2, images: ['products/2/c.webp'] },
      ]);
      mockPrismaService.product.updateMany.mockResolvedValue({ count: 2 });
      mockImageProcessor.deleteMany.mockResolvedValue(3);

      const purged = await service.purgeSoldProducts(7);

      expect(purged).toBe(2);
      expect(mockImageProcessor.deleteMany).toHaveBeenCalledWith([
        'products/1/a.webp',
        'products/1/b.webp',
        'products/2/c.webp',
      ]);
      expect(mockPrismaService.product.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1, 2] } },
        data: { deletedAt: expect.any(Date), images: [] },
      });
    });

    it('only considers products sold before the cutoff', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);

      await service.purgeSoldProducts(7);

      const where = mockPrismaService.product.findMany.mock.calls[0][0]
        .where as { soldAt: { lt: Date }; deletedAt: null };
      expect(where.deletedAt).toBeNull();
      const expected = Date.now() - 7 * 86_400_000;
      expect(Math.abs(where.soldAt.lt.getTime() - expected)).toBeLessThan(5000);
    });

    it('does nothing when nothing is due', async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);

      await expect(service.purgeSoldProducts(7)).resolves.toBe(0);
      expect(mockImageProcessor.deleteMany).not.toHaveBeenCalled();
      expect(mockPrismaService.product.updateMany).not.toHaveBeenCalled();
    });

    it('still purges when the image service could not delete', async () => {
      // An orphaned object costs storage; keeping the product listed is worse.
      mockPrismaService.product.findMany.mockResolvedValue([
        { id: 1, images: ['products/1/a.webp'] },
      ]);
      mockPrismaService.product.updateMany.mockResolvedValue({ count: 1 });
      mockImageProcessor.deleteMany.mockResolvedValue(0);

      await expect(service.purgeSoldProducts(7)).resolves.toBe(1);
      expect(mockPrismaService.product.updateMany).toHaveBeenCalled();
    });
  });
});
